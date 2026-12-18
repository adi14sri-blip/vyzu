import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { S3Client, GetObjectCommand, HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { Audience, ListingStatus, MediaKind, MediaStatus, PostKind } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { getAuthenticatedUser } from "../auth";
import { config } from "../config";
import { prisma } from "../db";
import { HttpError } from "../errors";
import { mediaQueue } from "../workers/media.queue";
import { assertCanViewPost } from "../posts.access";

export const mediaRouter = Router();
export const mediaStreamRouter = Router();
export const mediaPublicRouter = Router();

const s3 = config.S3_ENDPOINT && config.S3_ACCESS_KEY && config.S3_SECRET_KEY
  ? new S3Client({
    region: config.S3_REGION,
    endpoint: config.S3_ENDPOINT,
    forcePathStyle: true,
    credentials: { accessKeyId: config.S3_ACCESS_KEY!, secretAccessKey: config.S3_SECRET_KEY! }
  })
  : null;

mediaRouter.post("/uploads", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const input = z.object({
    kind: z.nativeEnum(MediaKind),
    mimeType: z.string().min(3).max(127).regex(/^[\w.+-]+\/[\w.+-]+$/),
    byteSize: z.number().int().positive().max(2_000_000_000)
  }).parse(request.body);
  if (!s3) throw new HttpError(503, "Object storage is not configured");
  const assetId = randomUUID();
  const storageKey = `users/${user.id}/${assetId}`;
  const asset = await prisma.mediaAsset.create({
    data: {
      id: assetId,
      uploaderId: user.id,
      kind: input.kind,
      status: MediaStatus.PENDING,
      storageKey,
      mimeType: input.mimeType,
      byteSize: BigInt(input.byteSize)
    }
  });
  const command = new PutObjectCommand({
    Bucket: config.S3_BUCKET,
    Key: storageKey,
    ContentType: input.mimeType
  });
  const uploadUrl = await getSignedUrl(s3, command, { expiresIn: 300 });
  response.status(201).json({
    asset: { ...asset, byteSize: asset.byteSize?.toString() ?? null },
    uploadUrl,
    expiresInSeconds: 300
  });
});

async function resolveMediaPlayback(asset: { id: string; storageKey: string; metadata: unknown }) {
  const metadata = typeof asset.metadata === "object" && asset.metadata !== null && !Array.isArray(asset.metadata)
    ? asset.metadata as Record<string, unknown>
    : {};
  const hlsKey = typeof metadata.hlsKey === "string" ? metadata.hlsKey : null;
  if (hlsKey) {
    const expiresAt = Math.floor(Date.now() / 1000) + 30 * 60;
    const signature = signMediaToken(asset.id, expiresAt);
    return {
      url: `/v1/media/${asset.id}/stream/index.m3u8?token=${expiresAt}.${signature}`,
      expiresAt: new Date(expiresAt * 1000).toISOString()
    };
  }
  if (!s3) throw new HttpError(503, "Object storage is not configured");
  const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: config.S3_BUCKET, Key: asset.storageKey }), { expiresIn: 300 });
  return { url, expiresInSeconds: 300 };
}

/**
 * Public playback for assets attached to a public, published video post so
 * anonymous guests can watch preview reels without an account. Anything else
 * falls through to the authenticated `/media/:assetId/playback` route below.
 */
mediaPublicRouter.get("/:assetId/playback", async (request, response, next) => {
  const parsed = z.object({ assetId: z.string().min(1) }).safeParse(request.params);
  if (!parsed.success) {
    next();
    return;
  }
  const asset = await prisma.mediaAsset.findFirst({
    where: { id: parsed.data.assetId, kind: MediaKind.VIDEO, status: MediaStatus.READY, deletedAt: null },
    select: { id: true, storageKey: true, metadata: true }
  });
  if (!asset) {
    next();
    return;
  }
  const publicReel = await prisma.postMedia.findFirst({
    where: {
      mediaAssetId: asset.id,
      post: {
        kind: PostKind.VIDEO,
        deletedAt: null,
        publishedAt: { not: null },
        audience: Audience.PUBLIC,
        groupId: null,
        author: { isPrivate: false, deletedAt: null }
      }
    },
    select: { postId: true }
  });
  if (!publicReel) {
    next();
    return;
  }
  response.json(await resolveMediaPlayback(asset));
});

mediaRouter.get("/:assetId/playback", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { assetId } = z.object({ assetId: z.string() }).parse(request.params);
  const asset = await prisma.mediaAsset.findFirst({
    where: { id: assetId, status: MediaStatus.READY, deletedAt: null }
  });
  if (!asset) throw new HttpError(404, "Media asset not found");
  await assertCanReadAsset(asset.id, user.id, asset.uploaderId);
  response.json(await resolveMediaPlayback(asset));
});

mediaStreamRouter.get("/:assetId/stream/:file", async (request, response) => {
  const { assetId, file } = z.object({
    assetId: z.string(),
    file: z.string().regex(/^(index\.m3u8|segment_\d{5}\.ts)$/)
  }).parse(request.params);
  const { token } = z.object({ token: z.string().min(1).max(160) }).parse(request.query);
  if (!isValidMediaToken(assetId, token)) throw new HttpError(403, "Invalid or expired media token");
  if (!s3) throw new HttpError(503, "Object storage is not configured");
  const asset = await prisma.mediaAsset.findFirst({
    where: { id: assetId, status: MediaStatus.READY, deletedAt: null },
    select: { storageKey: true, metadata: true }
  });
  if (!asset) throw new HttpError(404, "Media asset not found");
  const result = await s3.send(new GetObjectCommand({
    Bucket: config.S3_BUCKET,
    Key: `${asset.storageKey}/hls/${file}`
  }));
  if (!result.Body) throw new HttpError(404, "Media file not found");
  if (file === "index.m3u8") {
    const playlist = await result.Body.transformToString();
    const tokenQuery = encodeURIComponent(token);
    const signedPlaylist = playlist.split(/\r?\n/).map((line) => {
      if (!line || line.startsWith("#")) return line;
      if (!/^segment_\d{5}\.ts$/.test(line)) throw new HttpError(500, "Invalid HLS playlist content");
      return `/v1/media/${assetId}/stream/${line}?token=${tokenQuery}`;
    }).join("\n");
    response.type("application/vnd.apple.mpegurl").setHeader("Cache-Control", "private, no-store").send(signedPlaylist);
    return;
  }
  response.type("video/mp2t").setHeader("Cache-Control", "private, max-age=60");
  const body = result.Body;
  if ("pipe" in body) {
    body.pipe(response);
    return;
  }
  response.send(Buffer.from(await body.transformToByteArray()));
});

mediaRouter.post("/:assetId/complete", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { assetId } = z.object({ assetId: z.string() }).parse(request.params);
  const asset = await prisma.mediaAsset.findFirst({ where: { id: assetId, uploaderId: user.id, status: MediaStatus.PENDING } });
  if (!asset) throw new HttpError(404, "Upload asset not found");
  if (!s3) throw new HttpError(503, "Object storage is not configured");
  let uploaded;
  try {
    uploaded = await s3.send(new HeadObjectCommand({ Bucket: config.S3_BUCKET, Key: asset.storageKey }));
  } catch (error) {
    if (error instanceof Error && (error.name === "NotFound" || error.name === "NoSuchKey")) {
      throw new HttpError(409, "Upload has not reached object storage");
    }
    throw error;
  }
  if (uploaded.ContentLength !== undefined && Number(uploaded.ContentLength) !== Number(asset.byteSize)) {
    throw new HttpError(409, "Uploaded file size does not match the declared size");
  }
  if (uploaded.ContentType && uploaded.ContentType !== asset.mimeType) {
    throw new HttpError(409, "Uploaded file type does not match the declared type");
  }
  const updated = await prisma.mediaAsset.update({
    where: { id: asset.id },
    data: { status: asset.kind === "VIDEO" ? MediaStatus.PROCESSING : MediaStatus.READY }
  });
  if (asset.kind === "VIDEO") {
    try {
      await mediaQueue.add("transcode-hls", { assetId: asset.id }, {
        jobId: asset.id,
        attempts: 3,
        backoff: { type: "exponential", delay: 5_000 },
        removeOnComplete: 100,
        removeOnFail: 500
      });
    } catch (error) {
      await prisma.mediaAsset.update({
        where: { id: asset.id },
        data: { status: MediaStatus.FAILED, metadata: { processingError: "Unable to queue video processing" } }
      });
      throw error;
    }
  }
  response.status(202).json({ asset: updated });
});

mediaRouter.get("/:assetId/status", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { assetId } = z.object({ assetId: z.string() }).parse(request.params);
  const asset = await prisma.mediaAsset.findFirst({
    where: { id: assetId, uploaderId: user.id },
    select: { status: true }
  });
  if (!asset) throw new HttpError(404, "Media asset not found");
  response.json({ status: asset.status });
});

function signMediaToken(assetId: string, expiresAt: number) {
  return createHmac("sha256", config.JWT_ACCESS_SECRET).update(`${assetId}.${expiresAt}`).digest("hex");
}

function isValidMediaToken(assetId: string, token: string) {
  const match = /^(\d{10})\.([a-f0-9]{64})$/.exec(token);
  if (!match) return false;
  const expiresAt = Number(match[1]);
  if (expiresAt <= Math.floor(Date.now() / 1000)) return false;
  const expected = Buffer.from(signMediaToken(assetId, expiresAt), "hex");
  const supplied = Buffer.from(match[2]!, "hex");
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

async function assertCanReadAsset(assetId: string, viewerId: string, uploaderId: string | null) {
  if (viewerId === uploaderId) return;
  const [posts, listing, message, stories, avatar] = await Promise.all([
    prisma.postMedia.findMany({ where: { mediaAssetId: assetId }, select: { postId: true } }),
    prisma.listingMedia.findFirst({
      where: { mediaAssetId: assetId, listing: { status: ListingStatus.ACTIVE } },
      select: { listingId: true }
    }),
    prisma.messageMedia.findFirst({
      where: {
        mediaAssetId: assetId,
        message: {
          deletedAt: null,
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
          conversation: { members: { some: { userId: viewerId } } }
        }
      },
      select: { messageId: true }
    }),
    prisma.storyMedia.findMany({
      where: { mediaAssetId: assetId },
      include: { story: { select: { id: true, ownerId: true, visibility: true, expiresAt: true } } }
    }),
    prisma.user.findFirst({
      where: { avatarMediaId: assetId, deletedAt: null },
      select: { id: true, isPrivate: true }
    })
  ]);
  if (listing || message) return;
  if (avatar && (!avatar.isPrivate || avatar.id === viewerId)) return;
  if (avatar) {
    const avatarFollow = await prisma.follow.findUnique({
      where: { followerId_followingId: { followerId: viewerId, followingId: avatar.id } },
      select: { status: true }
    });
    if (avatarFollow?.status === "ACCEPTED") return;
  }
  for (const link of posts) {
    try {
      await assertCanViewPost(link.postId, viewerId);
      return;
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 404) throw error;
    }
  }
  for (const link of stories) {
    const story = link.story;
    if (story.ownerId === viewerId) return;
    if (story.expiresAt <= new Date()) continue;
    if (story.visibility === "EVERYONE") return;
    if (story.visibility === "FOLLOWERS" && (await prisma.follow.findUnique({
      where: { followerId_followingId: { followerId: viewerId, followingId: story.ownerId } },
      select: { status: true }
    }))?.status === "ACCEPTED") return;
    if (story.visibility === "CLOSE_FRIENDS" && await prisma.closeFriend.findUnique({
      where: { ownerId_memberId: { ownerId: story.ownerId, memberId: viewerId } },
      select: { id: true }
    })) return;
  }
  throw new HttpError(404, "Media asset not found");
}
