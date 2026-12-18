import { Router } from "express";
import { z } from "zod";
import { getAuthenticatedUser } from "../auth";
import { prisma } from "../db";
import { HttpError } from "../errors";

export const notificationsRouter = Router();

notificationsRouter.get("/", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const query = z.object({
    before: z.coerce.date().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50)
  }).parse(request.query);
  const items = await prisma.notification.findMany({
    where: {
      recipientId: user.id,
      ...(query.before ? { createdAt: { lt: query.before } } : {})
    },
    orderBy: { createdAt: "desc" },
    take: query.limit,
    include: { actor: { select: { id: true, username: true, displayName: true, avatar: true } } }
  });
  response.json({ items });
});

notificationsRouter.patch("/:notificationId/read", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { notificationId } = z.object({ notificationId: z.string() }).parse(request.params);
  const result = await prisma.notification.updateMany({
    where: { id: notificationId, recipientId: user.id, readAt: null },
    data: { readAt: new Date() }
  });
  if (!result.count) throw new HttpError(404, "Notification not found");
  response.status(204).end();
});

notificationsRouter.post("/read-all", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const result = await prisma.notification.updateMany({
    where: { recipientId: user.id, readAt: null },
    data: { readAt: new Date() }
  });
  response.json({ updatedCount: result.count });
});
