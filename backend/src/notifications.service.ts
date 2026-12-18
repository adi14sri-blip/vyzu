import type { Notification, NotificationKind, Prisma } from "@prisma/client";
import type { Server } from "socket.io";

let socketServer: Server | undefined;

export function attachNotificationSocket(server: Server) {
  socketServer = server;
}

export async function createNotification(
  transaction: Prisma.TransactionClient,
  input: {
    recipientId: string;
    actorId?: string | null;
    kind: NotificationKind;
    entityType?: string;
    entityId?: string;
    payload?: Prisma.InputJsonValue;
  }
): Promise<Notification> {
  return transaction.notification.create({
    data: {
      recipientId: input.recipientId,
      actorId: input.actorId ?? null,
      kind: input.kind,
      entityType: input.entityType ?? null,
      entityId: input.entityId ?? null,
      ...(input.payload !== undefined ? { payload: input.payload } : {})
    }
  });
}

export function broadcastNotification(notification: Notification) {
  socketServer?.to(`user:${notification.recipientId}`).emit("notification:new", notification);
}

export function emitRealtimeEvent(room: string, event: string, payload: unknown) {
  socketServer?.to(room).emit(event, payload);
}
