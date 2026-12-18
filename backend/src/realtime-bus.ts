import type { Server } from "socket.io";

let ioRef: Server | null = null;

export function setRealtimeServer(io: Server) {
  ioRef = io;
}

export function reelRoom(postId: string) {
  return `reel:${postId}`;
}

export function emitToRoom(room: string, event: string, payload: unknown) {
  ioRef?.to(room).emit(event, payload);
}
