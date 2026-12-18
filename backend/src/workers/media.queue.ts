import { Queue } from "bullmq";
import Redis from "ioredis";
import { config } from "../config";

const connection = new Redis(config.REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: false
});

export const mediaQueue = new Queue("vyzu-media", { connection });
