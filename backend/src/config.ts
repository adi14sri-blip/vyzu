import dotenv from "dotenv";
import { resolve } from "node:path";
import { z } from "zod";

dotenv.config({ path: resolve(__dirname, "../../.env") });

const optionalEnvString = z.preprocess(
  (value) => value === "" ? undefined : value,
  z.string().min(1).optional()
);
const optionalEnvEmail = z.preprocess(
  (value) => value === "" ? undefined : value,
  z.string().email().optional()
);
const optionalEnvUrl = z.preprocess(
  (value) => value === "" ? undefined : value,
  z.string().url().optional()
);

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4100),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url().default("redis://localhost:6379"),
  JWT_ACCESS_SECRET: z.string().min(32),
  JWT_ACCESS_TTL: z.string().regex(/^\d+[smhd]$/).default("15m"),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().max(365).default(30),
  WEB_ORIGIN: z.string().url().default("http://localhost:8081"),
  // Trust the hosting reverse proxy's X-Forwarded-For so per-IP rate limits do
  // not collapse every user behind Render's proxy into one shared bucket.
  TRUST_PROXY: z.enum(["true", "false"]).default("true"),
  // Extra comma-separated origins allowed by CORS (e.g. the Render Static Site).
  ALLOWED_ORIGINS: optionalEnvString,
  // Curated PeerTube instances (comma-separated HTTPS origins). Safe public defaults apply when unset.
  PEERTUBE_INSTANCES: optionalEnvString,
  // Extra comma-separated blocked keywords for PeerTube titles/descriptions/tags (defaults always enforced).
  PEERTUBE_BLOCKED_KEYWORDS: optionalEnvString,
  // Curated safe public Bluesky handles (comma-separated, without @). Safe defaults apply when unset.
  BLUESKY_SAFE_HANDLES: optionalEnvString,
  // Optional comma-separated public AT Protocol video feed generator URIs (app.bsky.feed.generator).
  ATPROTO_VIDEO_FEEDS: optionalEnvString,
  // Optional Pixabay API key. When unset, GET /v1/feed/pixabay returns { configured: false }.
  PIXABAY_API_KEY: optionalEnvString,
  // Discord application credentials for the Interactions endpoint and OAuth2.
  DISCORD_APP_ID: optionalEnvString,
  DISCORD_PUBLIC_KEY: optionalEnvString,
  DISCORD_CLIENT_SECRET: optionalEnvString,
  // Optional explicit OAuth redirect; defaults to /v1/auth/discord/callback on this host.
  DISCORD_REDIRECT_URI: optionalEnvUrl,
  // Public web client URL used for OAuth redirects (defaults to the Render Static Site).
  FRONTEND_URL: optionalEnvUrl,
  // Supabase Auth (email OTP + magic link). The publishable/anon key is safe for
  // server verification; never configure or use a service_role/secret key here.
  SUPABASE_URL: optionalEnvUrl,
  SUPABASE_ANON_KEY: optionalEnvString,
  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().default("us-east-1"),
  S3_BUCKET: z.string().default("vyzu-media"),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().optional(),
  SMTP_HOST: optionalEnvString,
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_SECURE: z.enum(["true", "false"]).default("false"),
  SMTP_USER: optionalEnvString,
  SMTP_PASSWORD: optionalEnvString,
  OTP_FROM: optionalEnvEmail,
  OTP_HASH_SECRET: z.preprocess(
    (value) => value === "" ? undefined : value,
    z.string().min(32).optional()
  ),
  // Inbox integrations (Rocket.Chat + Signal via signal-cli-rest-api). All optional:
  // when unset the Inbox keeps working with native Vyzu conversations only.
  INBOX_OWNER_EMAIL: optionalEnvEmail,
  ROCKETCHAT_URL: optionalEnvUrl,
  ROCKETCHAT_USER: optionalEnvString,
  ROCKETCHAT_PASSWORD: optionalEnvString,
  ROCKETCHAT_AUTH_TOKEN: optionalEnvString,
  ROCKETCHAT_USER_ID: optionalEnvString,
  ROCKETCHAT_SYNC_INTERVAL_MS: z.coerce.number().int().min(5000).max(3_600_000).default(20_000),
  SIGNAL_API_URL: optionalEnvUrl,
  SIGNAL_NUMBER: optionalEnvString,
  SIGNAL_SYNC_INTERVAL_MS: z.coerce.number().int().min(1000).max(3_600_000).default(15_000)
}).superRefine((value, context) => {
  if (Boolean(value.SMTP_USER) !== Boolean(value.SMTP_PASSWORD)) {
    context.addIssue({
      code: "custom",
      message: "SMTP_USER and SMTP_PASSWORD must be configured together",
      path: ["SMTP_USER"]
    });
  }
  if (Boolean(value.ROCKETCHAT_AUTH_TOKEN) !== Boolean(value.ROCKETCHAT_USER_ID)) {
    context.addIssue({
      code: "custom",
      message: "ROCKETCHAT_AUTH_TOKEN and ROCKETCHAT_USER_ID must be configured together",
      path: ["ROCKETCHAT_USER_ID"]
    });
  }
  if (Boolean(value.ROCKETCHAT_USER) !== Boolean(value.ROCKETCHAT_PASSWORD)) {
    context.addIssue({
      code: "custom",
      message: "ROCKETCHAT_USER and ROCKETCHAT_PASSWORD must be configured together",
      path: ["ROCKETCHAT_PASSWORD"]
    });
  }
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error("Invalid environment configuration:", parsed.error.flatten().fieldErrors);
  throw new Error("Environment configuration is invalid");
}

export const config = parsed.data;

/**
 * Explicit CORS allowlist: the configured WEB_ORIGIN, any comma-separated
 * ALLOWED_ORIGINS, the Render Static Site origin, and local dev servers.
 * Never use a wildcard on authenticated routes.
 */
export function getAllowedOrigins(): string[] {
  const candidates = [
    config.WEB_ORIGIN,
    ...(config.ALLOWED_ORIGINS?.split(",") ?? []),
    "https://vyzu-web.onrender.com",
    "http://localhost:8081",
    "http://localhost:19006",
    "http://localhost:3000"
  ];
  const origins = new Set<string>();
  for (const candidate of candidates) {
    try {
      origins.add(new URL(candidate.trim()).origin);
    } catch {
      // Ignore malformed entries instead of failing startup.
    }
  }
  return [...origins];
}

export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true; // Same-origin / server-to-server requests carry no Origin header.
  return getAllowedOrigins().includes(origin);
}
