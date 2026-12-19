import { randomBytes, timingSafeEqual } from "node:crypto";
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { createSession } from "../auth";
import { config } from "../config";
import { ensureDiscordUser } from "../discord.service";
import { HttpError } from "../errors";
import { redisRateLimit } from "../rate-limit";
import { redis } from "../redis";

const DISCORD_AUTHORIZE_URL = "https://discord.com/oauth2/authorize";
const DISCORD_TOKEN_URL = "https://discord.com/api/v10/oauth2/token";
const DISCORD_USER_URL = "https://discord.com/api/v10/users/@me";
const STATE_COOKIE_NAME = "vyzu_discord_oauth_state";
const STATE_COOKIE_PATH = "/v1/auth/discord";
const STATE_TTL_SECONDS = 600;
const DEFAULT_FRONTEND_URL = "https://vyzu-web.onrender.com";

const stateQuerySchema = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/);
const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional()
});
const discordProfileSchema = z.object({
  id: z.string().regex(/^\d{5,32}$/),
  username: z.string().min(1).max(100),
  global_name: z.string().max(100).nullable().optional()
});

function getDiscordCredentials(): { appId: string; clientSecret: string } | null {
  const appId = config.DISCORD_APP_ID?.trim();
  const clientSecret = config.DISCORD_CLIENT_SECRET?.trim();
  if (!appId || !clientSecret || !/^\d{17,20}$/.test(appId)) return null;
  return { appId, clientSecret };
}

function isHttpsRequest(request: Request): boolean {
  const forwardedProto = request.header("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  if (forwardedProto) return forwardedProto === "https";
  return request.protocol === "https" || config.NODE_ENV === "production";
}

function getFrontendUrl(): string {
  const raw = config.FRONTEND_URL?.trim() || (
    config.NODE_ENV === "production" ? DEFAULT_FRONTEND_URL : config.WEB_ORIGIN
  );
  return raw.replace(/\/+$/, "");
}

function getRedirectUri(request: Request): string {
  if (config.DISCORD_REDIRECT_URI) return config.DISCORD_REDIRECT_URI;
  const forwardedProto = request.header("x-forwarded-proto")?.split(",")[0]?.trim();
  const forwardedHost = request.header("x-forwarded-host")?.split(",")[0]?.trim();
  const protocol = forwardedProto || request.protocol || "https";
  const host = forwardedHost || request.get("host") || `localhost:${config.PORT}`;
  return `${protocol}://${host}/v1/auth/discord/callback`;
}

function stateCookie(state: string, maxAgeSeconds: number, secure: boolean): string {
  return [
    `${STATE_COOKIE_NAME}=${state}`,
    `Max-Age=${maxAgeSeconds}`,
    "HttpOnly",
    "SameSite=Lax",
    `Path=${STATE_COOKIE_PATH}`,
    ...(secure ? ["Secure"] : [])
  ].join("; ");
}

function readCookie(request: Request, name: string): string | undefined {
  const header = request.header("cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return undefined;
}

function statesMatch(cookieState: string | undefined, queryState: string): boolean {
  if (!cookieState) return false;
  const left = Buffer.from(cookieState, "utf8");
  const right = Buffer.from(queryState, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function buildAuthorizeUrl(appId: string, redirectUri: string, state: string): string {
  const url = new URL(DISCORD_AUTHORIZE_URL);
  url.searchParams.set("client_id", appId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", "identify");
  url.searchParams.set("state", state);
  return url.toString();
}

async function exchangeDiscordCode(input: {
  appId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
}): Promise<{ accessToken: string }> {
  let response: globalThis.Response;
  try {
    response = await fetch(DISCORD_TOKEN_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({
        client_id: input.appId,
        client_secret: input.clientSecret,
        grant_type: "authorization_code",
        code: input.code,
        redirect_uri: input.redirectUri
      }),
      signal: AbortSignal.timeout(10_000)
    });
  } catch {
    throw new HttpError(502, "Discord sign-in failed");
  }
  if (!response.ok) {
    console.error("[discord-oauth] token exchange failed with status", response.status);
    throw new HttpError(502, "Discord sign-in failed");
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new HttpError(502, "Discord sign-in failed");
  }
  const token = tokenResponseSchema.safeParse(body);
  if (!token.success) throw new HttpError(502, "Discord sign-in failed");
  return { accessToken: token.data.access_token };
}

async function fetchDiscordProfile(accessToken: string): Promise<{ id: string; username: string; displayName: string }> {
  let response: globalThis.Response;
  try {
    response = await fetch(DISCORD_USER_URL, {
      headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10_000)
    });
  } catch {
    throw new HttpError(502, "Discord sign-in failed");
  }
  if (!response.ok) {
    console.error("[discord-oauth] profile fetch failed with status", response.status);
    throw new HttpError(502, "Discord sign-in failed");
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new HttpError(502, "Discord sign-in failed");
  }
  const profile = discordProfileSchema.safeParse(body);
  if (!profile.success) throw new HttpError(502, "Discord sign-in failed");
  return {
    id: profile.data.id,
    username: profile.data.username,
    displayName: profile.data.global_name?.trim() || profile.data.username
  };
}

export async function discordAuthStartHandler(request: Request, response: Response): Promise<void> {
  const credentials = getDiscordCredentials();
  if (!credentials) {
    response.status(503).json({ error: "Discord sign-in is not configured" });
    return;
  }

  const state = randomBytes(32).toString("base64url");
  const stored = await redis.set(
    `vyzu:oauth:discord:state:${state}`,
    "1",
    "EX",
    STATE_TTL_SECONDS,
    "NX"
  );
  if (stored !== "OK") {
    throw new HttpError(503, "Could not start Discord sign-in");
  }

  const secure = isHttpsRequest(request);
  response.setHeader("Set-Cookie", stateCookie(state, STATE_TTL_SECONDS, secure));
  response.redirect(302, buildAuthorizeUrl(credentials.appId, getRedirectUri(request), state));
}

export async function discordAuthCallbackHandler(request: Request, response: Response): Promise<void> {
  const credentials = getDiscordCredentials();
  if (!credentials) {
    response.status(503).json({ error: "Discord sign-in is not configured" });
    return;
  }

  const query = z.object({
    code: z.string().min(1).max(512),
    state: stateQuerySchema
  }).safeParse(request.query);
  if (!query.success) {
    throw new HttpError(400, "Missing or invalid Discord OAuth parameters");
  }

  const stateKey = `vyzu:oauth:discord:state:${query.data.state}`;
  // Single-use state: read and delete atomically.
  const stored = await redis.eval(
    "local v = redis.call('GET', KEYS[1]); if v then redis.call('DEL', KEYS[1]) end; return v",
    1,
    stateKey
  ) as string | null;
  const cookieState = readCookie(request, STATE_COOKIE_NAME);
  const secure = isHttpsRequest(request);
  if (!stored || !statesMatch(cookieState, query.data.state)) {
    response.setHeader("Set-Cookie", stateCookie("", 0, secure));
    throw new HttpError(400, "Invalid or expired Discord sign-in state");
  }

  const redirectUri = getRedirectUri(request);
  const token = await exchangeDiscordCode({
    appId: credentials.appId,
    clientSecret: credentials.clientSecret,
    code: query.data.code,
    redirectUri
  });
  const discordProfile = await fetchDiscordProfile(token.accessToken);
  const user = await ensureDiscordUser({
    discordUserId: discordProfile.id,
    discordUsername: discordProfile.username,
    displayName: discordProfile.displayName
  });
  const session = await createSession(user);

  const frontendUrl = new URL(getFrontendUrl());
  frontendUrl.hash = new URLSearchParams({
    provider: "discord",
    accessToken: session.accessToken,
    refreshToken: session.refreshToken
  }).toString();

  response.setHeader("Set-Cookie", stateCookie("", 0, secure));
  response.redirect(302, frontendUrl.toString());
}

export const discordAuthRouter = Router();
discordAuthRouter.use(redisRateLimit({ windowMs: 60_000, limit: 20, namespace: "auth-discord" }));
discordAuthRouter.get("/", discordAuthStartHandler);
discordAuthRouter.get("/callback", discordAuthCallbackHandler);
