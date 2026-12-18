import { createHash, randomBytes } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import type { User } from "@prisma/client";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { config } from "./config";
import { prisma } from "./db";
import { HttpError } from "./errors";

export type AuthenticatedRequest = Request & { user: Pick<User, "id" | "username"> };

declare global {
  namespace Express {
    interface Request {
      user?: Pick<User, "id" | "username">;
    }
  }
}

const accessClaims = z.object({ sub: z.string(), username: z.string() });

export function getAuthenticatedUser(request: Request): Pick<User, "id" | "username"> {
  if (!request.user) throw new HttpError(401, "Authentication required");
  return request.user;
}

function hashToken(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function createAccessToken(user: Pick<User, "id" | "username">): string {
  return jwt.sign({ username: user.username }, config.JWT_ACCESS_SECRET, {
    subject: user.id,
    expiresIn: config.JWT_ACCESS_TTL as NonNullable<jwt.SignOptions["expiresIn"]>,
    issuer: "vyzu-api",
    audience: "vyzu-client"
  });
}

export async function createSession(user: Pick<User, "id" | "username">) {
  const tokenSecret = randomBytes(48).toString("base64url");
  const expiresAt = new Date(Date.now() + config.REFRESH_TOKEN_TTL_DAYS * 86_400_000);
  await prisma.authSession.create({
    data: { userId: user.id, refreshTokenHash: hashToken(tokenSecret), expiresAt }
  });
  return {
    accessToken: createAccessToken(user),
    refreshToken: tokenSecret,
    expiresIn: config.JWT_ACCESS_TTL
  };
}

export async function refreshSession(refreshToken: string) {
  const tokenHash = hashToken(refreshToken);
  const existing = await prisma.authSession.findUnique({ where: { refreshTokenHash: tokenHash }, include: { user: true } });
  if (!existing || existing.revokedAt || existing.expiresAt <= new Date() || existing.user.deletedAt) {
    throw new HttpError(401, "Invalid or expired refresh token");
  }
  const nextToken = randomBytes(48).toString("base64url");
  const expiresAt = new Date(Date.now() + config.REFRESH_TOKEN_TTL_DAYS * 86_400_000);
  const updated = await prisma.$transaction(async (transaction) => {
    const revoked = await transaction.authSession.updateMany({
      where: { id: existing.id, revokedAt: null, refreshTokenHash: tokenHash },
      data: { revokedAt: new Date() }
    });
    if (revoked.count !== 1) return false;
    await transaction.authSession.create({
      data: {
        userId: existing.userId,
        refreshTokenHash: hashToken(nextToken),
        expiresAt
      }
    });
    return true;
  });
  if (!updated) throw new HttpError(401, "Refresh token has already been used");
  return {
    accessToken: createAccessToken(existing.user),
    refreshToken: nextToken,
    expiresIn: config.JWT_ACCESS_TTL
  };
}

async function resolveBearerUser(request: Request): Promise<Pick<User, "id" | "username">> {
  const authorization = request.header("authorization");
  if (!authorization?.startsWith("Bearer ")) {
    throw new HttpError(401, "A bearer access token is required");
  }
  try {
    const payload = jwt.verify(authorization.slice(7), config.JWT_ACCESS_SECRET, {
      issuer: "vyzu-api",
      audience: "vyzu-client"
    });
    const claims = accessClaims.safeParse(payload);
    if (!claims.success) throw new HttpError(401, "Invalid access token");
    const user = await prisma.user.findFirst({
      where: { id: claims.data.sub, deletedAt: null },
      select: { id: true, username: true }
    });
    if (!user) throw new HttpError(401, "User account is unavailable");
    return user;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      throw new HttpError(401, "Invalid or expired access token");
    }
    throw error;
  }
}

export async function authenticate(request: Request, _response: Response, next: NextFunction) {
  try {
    request.user = await resolveBearerUser(request);
    next();
  } catch (error) {
    next(error);
  }
}

/**
 * Allows either a signed-in user (valid Bearer token) or an anonymous guest
 * when no Authorization header is sent. Invalid/expired tokens still 401 so the
 * client can refresh them instead of silently degrading to guest access.
 */
export async function optionalAuthenticate(request: Request, _response: Response, next: NextFunction) {
  if (!request.header("authorization")) {
    next();
    return;
  }
  try {
    request.user = await resolveBearerUser(request);
    next();
  } catch (error) {
    next(error);
  }
}

export async function verifyPassword(password: string, passwordHash: string): Promise<boolean> {
  return bcrypt.compare(password, passwordHash);
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 12);
}

export async function revokeRefreshToken(refreshToken: string, userId: string) {
  await prisma.authSession.updateMany({
    where: { refreshTokenHash: hashToken(refreshToken), userId, revokedAt: null },
    data: { revokedAt: new Date() }
  });
}
