import type { Request, Response, NextFunction } from "express";
import { redis } from "./redis";

const counterScript = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return { count, redis.call('PTTL', KEYS[1]) }
`;

export function redisRateLimit(options: { windowMs: number; limit: number; namespace: string }) {
  return async (request: Request, response: Response, next: NextFunction) => {
    try {
      const identity = request.ip ?? request.socket.remoteAddress ?? "unknown";
      const key = `vyzu:ratelimit:${options.namespace}:${identity}`;
      const result = await redis.eval(counterScript, 1, key, options.windowMs) as [number, number];
      const [count, ttl] = result;
      response.setHeader("RateLimit-Limit", options.limit);
      response.setHeader("RateLimit-Remaining", Math.max(0, options.limit - count));
      response.setHeader("RateLimit-Reset", Math.ceil(Date.now() / 1000 + Math.max(ttl, 0) / 1000));
      if (count > options.limit) {
        response.status(429).json({ error: "Too many requests; try again later" });
        return;
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}
