import { Audience, MediaStatus, NotificationKind, PostKind } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { getAuthenticatedUser } from "../auth";
import { prisma } from "../db";
import { HttpError } from "../errors";
import { assertCanViewPost } from "../posts.access";
import { broadcastNotification, createNotification } from "../notifications.service";
import { emitToRoom, reelRoom } from "../realtime-bus";
import { toCommentDto } from "../reels.service";

export const postsRouter = Router();
const MAX_USER_REELS = 2;

const postSchema = z.object({
  kind: z.nativeEnum(PostKind),
  audience: z.nativeEnum(Audience).default(Audience.FOLLOWERS),
  caption: z.string().max(5000).optional(),
  mentionUsernames: z.array(z.string().trim().min(1).max(30).regex(/^[a-zA-Z0-9._]+$/)).max(10).default([]),
  groupId: z.string().optional(),
  mediaAssetIds: z.array(z.string().min(1)).max(20).default([]),
  isAiGenerated: z.boolean().default(false),
  textBackground: z.string().max(32).optional(),
  feeling: z.string().max(80).optional(),
  activity: z.string().max(80).optional(),
  locationName: z.string().max(255).optional()
}).superRefine((post, context) => {
  if (["PHOTO", "CAROUSEL", "VIDEO"].includes(post.kind) && post.mediaAssetIds.length === 0) {
    context.addIssue({ code: "custom", path: ["mediaAssetIds"], message: "Media posts require at least one asset" });
  }
  if (post.kind === "PHOTO" && post.mediaAssetIds.length !== 1) {
    context.addIssue({ code: "custom", path: ["mediaAssetIds"], message: "A photo post contains one media asset" });
  }
});

postsRouter.post("/", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const input = postSchema.parse(request.body);
  const mentionUsernames = [...new Set(input.mentionUsernames.map((username) => username.toLowerCase()))];
  if (input.kind === PostKind.VIDEO) {
    if (input.mediaAssetIds.length !== 1) throw new HttpError(400, "A Reel must contain one video");
    const reelCount = await prisma.post.count({
      where: { authorId: user.id, kind: PostKind.VIDEO, deletedAt: null }
    });
    if (reelCount >= MAX_USER_REELS) throw new HttpError(409, "You can create up to two Reels.");
  }
  if ((input.audience === Audience.GROUP) !== Boolean(input.groupId)) {
    throw new HttpError(400, "Group posts require a groupId and non-group posts cannot use one");
  }
  if (input.groupId) {
    const membership = await prisma.groupMember.findUnique({
      where: { groupId_userId: { groupId: input.groupId, userId: user.id } },
      select: { userId: true }
    });
    if (!membership) throw new HttpError(403, "Join the group before creating a group post");
  }
  const media = input.mediaAssetIds.length
    ? await prisma.mediaAsset.findMany({
      where: { id: { in: input.mediaAssetIds }, uploaderId: user.id, status: MediaStatus.READY, deletedAt: null },
      select: { id: true }
    })
    : [];
  if (media.length !== input.mediaAssetIds.length) throw new HttpError(400, "One or more media assets are unavailable");
  if (input.kind === PostKind.VIDEO && media.length === 1) {
    const videoAsset = await prisma.mediaAsset.findFirst({
      where: { id: media[0]!.id, kind: "VIDEO" },
      select: { id: true }
    });
    if (!videoAsset) throw new HttpError(400, "A Reel must use a video asset");
  }
  const mentionUsers = mentionUsernames.length
    ? await prisma.user.findMany({
      where: {
        username: { in: mentionUsernames },
        deletedAt: null,
        OR: [
          { isPrivate: false },
          { incomingFollows: { some: { followerId: user.id, status: "ACCEPTED" } } }
        ],
        NOT: {
          OR: [
            { blocksInitiated: { some: { blockedId: user.id } } },
            { blocksReceived: { some: { blockerId: user.id } } }
          ]
        }
      },
      select: { id: true, username: true, displayName: true }
    })
    : [];
  if (mentionUsers.length !== mentionUsernames.length) {
    throw new HttpError(400, "One or more tagged accounts are unavailable");
  }
  if (mentionUsers.some((mentioned) => !new RegExp(`(^|\\s)@${mentioned.username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|\\s|[.,!?])`, "i").test(input.caption ?? ""))) {
    throw new HttpError(400, "Include each tagged account in the post caption using @username");
  }
  const { post, notifications } = await prisma.$transaction(async (transaction) => {
    const createdPost = await transaction.post.create({
      data: {
        authorId: user.id,
        groupId: input.groupId ?? null,
        kind: input.kind,
        audience: input.audience,
        caption: input.caption ?? null,
        textBackground: input.textBackground ?? null,
        feeling: input.feeling ?? null,
        activity: input.activity ?? null,
        locationName: input.locationName ?? null,
        isAiGenerated: input.isAiGenerated,
        publishedAt: new Date(),
        media: {
          create: input.mediaAssetIds.map((mediaAssetId, position) => ({ mediaAssetId, position }))
        },
        taggedUsers: {
          create: mentionUsers.map((mentioned) => ({ userId: mentioned.id }))
        }
      },
      include: {
        author: { select: { id: true, username: true, displayName: true, isVerified: true } },
        media: { orderBy: { position: "asc" }, include: { mediaAsset: true } },
        taggedUsers: { include: { user: { select: { id: true, username: true, displayName: true } } } },
        _count: { select: { reactions: true, comments: true, reposts: true } }
      }
    });
    const createdNotifications = await Promise.all(mentionUsers
      .filter((mentioned) => mentioned.id !== user.id)
      .map((mentioned) => createNotification(transaction, {
        recipientId: mentioned.id,
        actorId: user.id,
        kind: NotificationKind.MENTION,
        entityType: "post",
        entityId: createdPost.id,
        payload: { postId: createdPost.id, username: user.username }
      })));
    return { post: createdPost, notifications: createdNotifications };
  });
  notifications.forEach(broadcastNotification);
  response.status(201).json({ post });
});

postsRouter.get("/my/reels", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const [count, items] = await Promise.all([
    prisma.post.count({
      where: { authorId: user.id, kind: PostKind.VIDEO, deletedAt: null }
    }),
    prisma.post.findMany({
      where: { authorId: user.id, kind: PostKind.VIDEO, deletedAt: null, publishedAt: { not: null } },
      orderBy: [{ publishedAt: "desc" }, { id: "desc" }],
      take: MAX_USER_REELS,
      include: {
        author: { select: { id: true, username: true, displayName: true, isVerified: true } },
        media: { orderBy: { position: "asc" }, include: { mediaAsset: true } },
        _count: { select: { reactions: true, comments: true, reposts: true } }
      }
    })
  ]);
  response.json({ count, items });
});

postsRouter.put("/:postId/reaction", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { postId } = z.object({ postId: z.string() }).parse(request.params);
  const { type } = z.object({ type: z.enum(["LIKE", "LOVE", "CARE", "HAHA", "WOW", "SAD", "ANGRY"]) }).parse(request.body);
  await assertCanViewPost(postId, user.id);
  const post = await prisma.post.findUniqueOrThrow({ where: { id: postId }, select: { authorId: true } });
  const existing = await prisma.postReaction.findUnique({
    where: { postId_userId: { postId, userId: user.id } },
    select: { id: true }
  });
  const { reaction, notification } = await prisma.$transaction(async (transaction) => {
    const currentReaction = await transaction.postReaction.upsert({
      where: { postId_userId: { postId, userId: user.id } },
      create: { postId, userId: user.id, type },
      update: { type }
    });
    const newNotification = !existing && post.authorId !== user.id
      ? await createNotification(transaction, {
        recipientId: post.authorId,
        actorId: user.id,
        kind: NotificationKind.POST_REACTION,
        entityType: "post",
        entityId: postId,
        payload: { reaction: type }
      })
      : null;
    return { reaction: currentReaction, notification: newNotification };
  });
  if (notification) broadcastNotification(notification);
  const reactionCount = await prisma.postReaction.count({ where: { postId } });
  emitToRoom(reelRoom(postId), "reel:likes", { postId, reactions: reactionCount });
  response.json({ reaction });
});

postsRouter.delete("/:postId/reaction", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { postId } = z.object({ postId: z.string() }).parse(request.params);
  await assertCanViewPost(postId, user.id);
  await prisma.postReaction.deleteMany({ where: { postId, userId: user.id } });
  const reactionCount = await prisma.postReaction.count({ where: { postId } });
  emitToRoom(reelRoom(postId), "reel:likes", { postId, reactions: reactionCount });
  response.status(204).end();
});

postsRouter.post("/:postId/comments", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { postId } = z.object({ postId: z.string() }).parse(request.params);
  const input = z.object({ body: z.string().trim().min(1).max(5000), parentId: z.string().optional() }).parse(request.body);
  const post = await assertCanViewPost(postId, user.id);
  const settings = await prisma.post.findFirst({
    where: { id: postId, deletedAt: null, commentsEnabled: true },
    select: { id: true }
  });
  if (!settings) throw new HttpError(404, "Post not found or comments are disabled");
  if (input.parentId) {
    const parent = await prisma.comment.findFirst({ where: { id: input.parentId, postId, deletedAt: null } });
    if (!parent) throw new HttpError(400, "Reply target is not a comment on this post");
  }
  const postAuthor = await prisma.post.findUniqueOrThrow({ where: { id: postId }, select: { authorId: true } });
  const { comment, notifications } = await prisma.$transaction(async (transaction) => {
    const createdComment = await transaction.comment.create({
      data: { postId, authorId: user.id, body: input.body, parentId: input.parentId ?? null }
    });
    const recipients = new Set([postAuthor.authorId]);
    if (input.parentId) {
      const parentComment = await transaction.comment.findUnique({ where: { id: input.parentId }, select: { authorId: true } });
      if (parentComment) recipients.add(parentComment.authorId);
    }
    recipients.delete(user.id);
    const newNotifications = await Promise.all([...recipients].map((recipientId) => createNotification(transaction, {
      recipientId,
      actorId: user.id,
      kind: input.parentId ? NotificationKind.COMMENT_REPLY : NotificationKind.COMMENT,
      entityType: "comment",
      entityId: createdComment.id,
      payload: { postId }
    })));
    return { comment: createdComment, notifications: newNotifications };
  });
  notifications.forEach(broadcastNotification);
  const createdWithAuthor = await prisma.comment.findUnique({
    where: { id: comment.id },
    include: { author: { select: { id: true, username: true, displayName: true } } }
  });
  if (createdWithAuthor) {
    emitToRoom(reelRoom(postId), "reel:comment:new", toCommentDto(createdWithAuthor));
  }
  response.status(201).json({ comment: createdWithAuthor ?? comment });
});

postsRouter.patch("/:postId/comments/:commentId", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { postId, commentId } = z.object({ postId: z.string(), commentId: z.string() }).parse(request.params);
  const { body } = z.object({ body: z.string().trim().min(1).max(5000) }).parse(request.body);
  await assertCanViewPost(postId, user.id);
  const comment = await prisma.comment.findFirst({ where: { id: commentId, postId, authorId: user.id, deletedAt: null } });
  if (!comment) throw new HttpError(404, "Comment not found");
  if (Date.now() - comment.createdAt.getTime() > 15 * 60_000) throw new HttpError(403, "Comments can only be edited for 15 minutes");
  const updated = await prisma.comment.update({ where: { id: comment.id }, data: { body, editedAt: new Date() } });
  response.json({ comment: updated });
});
