import cors from "cors";
import express from "express";
import { createServer } from "node:http";
import helmet from "helmet";
import { Server } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import { config, isAllowedOrigin } from "./config";
import { prisma } from "./db";
import { errorHandler, HttpError } from "./errors";
import { redis } from "./redis";
import { registerRealtime } from "./realtime";
import { setRealtimeServer } from "./realtime-bus";
import { redisRateLimit } from "./rate-limit";
import { apiRouter } from "./routes";
import { discordInteractionsHandler, discordInteractionsInfoHandler } from "./routes/discord.routes";
import { syncPixelfedReels } from "./pixelfed.service";
import { startInboxIntegrations, stopInboxIntegrations } from "./inbox-integrations";
import { mediaQueue } from "./workers/media.queue";

async function main() {
  await prisma.$connect();
  await redis.connect();
  await redis.ping();

  const corsOrigin = (origin: string | undefined, callback: (error: Error | null, allow?: boolean) => void) => {
    if (isAllowedOrigin(origin)) callback(null, true);
    else callback(new HttpError(403, "Origin not allowed"));
  };

  const app = express();
  app.disable("x-powered-by");
  // Render (and most Node hosts) terminate TLS at a reverse proxy. Without
  // this, req.ip is the proxy address and rate limits become global across all
  // users, making sign-in/sign-up/OTP fail with 429 under normal traffic.
  app.set("trust proxy", config.TRUST_PROXY === "true" ? 1 : false);
  app.set("json replacer", (_key: string, value: unknown) => typeof value === "bigint" ? value.toString() : value);
  app.use(helmet());
  app.use(cors({ origin: corsOrigin, credentials: true }));
  // Discord verifies the exact raw body, so this route runs before express.json().
  app.get("/v1/discord/interactions", discordInteractionsInfoHandler);
  app.post(
    "/v1/discord/interactions",
    express.raw({ type: () => true, limit: "1mb" }),
    discordInteractionsHandler
  );
  app.use(express.json({ limit: "1mb" }));
  app.get("/", (_request, response) => {
    response.json({
      name: "Vyzu API",
      status: "ok",
      version: "v1",
      health: "/v1/health",
      note: "This host serves the Vyzu API only. Use the /v1 routes from the Vyzu client."
    });
  });
  app.get("/health", (_request, response) => response.json({ status: "ok" }));
  app.use("/v1", redisRateLimit({ windowMs: 60_000, limit: 120, namespace: "api" }));
  app.use("/v1", apiRouter);
  app.use("/v1", (_request, response) => response.status(404).json({ error: "Route not found" }));
  app.use(errorHandler);

  const httpServer = createServer(app);
  const io = new Server(httpServer, {
    cors: { origin: corsOrigin, credentials: true },
    maxHttpBufferSize: 1_000_000
  });
  const pubClient = redis.duplicate();
  const subClient = redis.duplicate();
  await Promise.all([pubClient.connect(), subClient.connect()]);
  io.adapter(createAdapter(pubClient, subClient));
  registerRealtime(io);
  setRealtimeServer(io);

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(config.PORT, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });
  console.info(`Vyzu API listening on http://localhost:${config.PORT}/v1`);
  void syncPixelfedReels().catch((error: unknown) => {
    console.error("Initial Pixelfed sync failed:", error instanceof Error ? error.message : error);
  });
  startInboxIntegrations();

  const shutdown = async () => {
    console.info("Shutting down Vyzu API");
    stopInboxIntegrations();
    await new Promise<void>((resolve) => io.close(() => resolve()));
    await Promise.allSettled([
      pubClient.quit(),
      subClient.quit(),
      redis.quit(),
      mediaQueue.close(),
      prisma.$disconnect()
    ]);
  };
  process.once("SIGINT", () => { void shutdown(); });
  process.once("SIGTERM", () => { void shutdown(); });
}

main().catch(async (error: unknown) => {
  console.error("API startup failed:", error);
  await Promise.allSettled([prisma.$disconnect(), redis.quit()]);
  process.exitCode = 1;
});
