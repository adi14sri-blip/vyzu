import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Worker } from "bullmq";
import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import Redis from "ioredis";
import { MediaStatus } from "@prisma/client";
import { config } from "../config";
import { prisma } from "../db";

if (!config.S3_ENDPOINT || !config.S3_ACCESS_KEY || !config.S3_SECRET_KEY) {
  throw new Error("S3 endpoint and credentials are required by the media worker");
}

const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null, enableReadyCheck: false });
const s3 = new S3Client({
  region: config.S3_REGION,
  endpoint: config.S3_ENDPOINT,
  forcePathStyle: true,
  credentials: { accessKeyId: config.S3_ACCESS_KEY, secretAccessKey: config.S3_SECRET_KEY }
});

async function transcodeToHls(assetId: string, finalAttempt: boolean) {
  const asset = await prisma.mediaAsset.findUnique({ where: { id: assetId } });
  if (!asset || asset.status !== MediaStatus.PROCESSING) return;
  const workspace = await mkdtemp(join(tmpdir(), "vyzu-media-"));
  const inputPath = join(workspace, "source");
  const outputDirectory = join(workspace, "hls");
  const outputPlaylist = join(outputDirectory, "index.m3u8");
  await mkdir(outputDirectory);
  try {
    const source = await s3.send(new GetObjectCommand({ Bucket: config.S3_BUCKET, Key: asset.storageKey }));
    if (!source.Body) throw new Error("Uploaded video object has no readable body");
    await pipeline(source.Body as NodeJS.ReadableStream, createWriteStream(inputPath));
    await new Promise<void>((resolve, reject) => {
      const ffmpeg = spawn("ffmpeg", [
        "-hide_banner", "-loglevel", "error", "-y",
        "-i", inputPath,
        "-map", "0:v:0", "-map", "0:a?",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
        "-c:a", "aac", "-b:a", "128k",
        "-f", "hls", "-hls_time", "6", "-hls_playlist_type", "vod",
        "-hls_segment_filename", join(outputDirectory, "segment_%05d.ts"),
        outputPlaylist
      ], { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      ffmpeg.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      const timeout = setTimeout(() => ffmpeg.kill("SIGKILL"), 10 * 60_000);
      ffmpeg.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      ffmpeg.once("close", (code) => {
        clearTimeout(timeout);
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg exited with code ${code}: ${stderr.slice(-2000)}`));
      });
    });

    const files = await readdir(outputDirectory);
    for (const file of files) {
      const contentType = file.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp2t";
      await s3.send(new PutObjectCommand({
        Bucket: config.S3_BUCKET,
        Key: `${asset.storageKey}/hls/${file}`,
        Body: createReadStream(join(outputDirectory, file)),
        ContentType: contentType
      }));
    }
    await prisma.mediaAsset.update({
      where: { id: asset.id },
      data: {
        status: MediaStatus.READY,
        metadata: { hlsKey: `${asset.storageKey}/hls/index.m3u8` }
      }
    });
  } catch (error) {
    if (finalAttempt) {
      await prisma.mediaAsset.update({
        where: { id: asset.id },
        data: { status: MediaStatus.FAILED, metadata: { processingError: error instanceof Error ? error.message : "Unknown media processing error" } }
      });
    }
    throw error;
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

const worker = new Worker("vyzu-media", async (job) => {
  if (job.name !== "transcode-hls") throw new Error(`Unsupported media job: ${job.name}`);
  const { assetId } = job.data as { assetId: string };
  const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
  await transcodeToHls(assetId, finalAttempt);
}, { connection: redis, concurrency: 2 });

worker.on("completed", (job) => console.info(`Media job ${job.id} completed`));
worker.on("failed", (job, error) => console.error(`Media job ${job?.id ?? "unknown"} failed:`, error));

async function shutdown() {
  await worker.close();
  await Promise.all([redis.quit(), prisma.$disconnect()]);
}

process.once("SIGINT", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });
console.info("Vyzu media worker listening for HLS transcode jobs");
