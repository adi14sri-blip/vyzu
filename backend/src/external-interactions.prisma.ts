import type { ExternalSource, PrismaClient } from "@prisma/client";
import { prisma } from "./db";
import type {
  ExternalBookmarkRecord,
  ExternalInteractionStore,
  ExternalSourceDb,
  VyzuExternalComment
} from "./external-interactions.service";

type DbClient = Pick<
  PrismaClient,
  "externalReaction" | "externalBookmark" | "externalComment"
>;

function keyOf(source: ExternalSourceDb, externalId: string): string {
  return `${source}:${externalId}`;
}

function toIso(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString();
}

export function createPrismaExternalInteractionStore(client: DbClient = prisma): ExternalInteractionStore {
  return {
    persistent: true,

    async like(source, externalId, userId) {
      await client.externalReaction.upsert({
        where: { source_externalId_userId: { source, externalId, userId } },
        update: {},
        create: { source, externalId, userId }
      });
    },

    async unlike(source, externalId, userId) {
      await client.externalReaction.deleteMany({ where: { source, externalId, userId } });
    },

    async hasLiked(source, externalId, userId) {
      const row = await client.externalReaction.findUnique({
        where: { source_externalId_userId: { source, externalId, userId } },
        select: { id: true }
      });
      return Boolean(row);
    },

    async countLikes(source, externalId) {
      return client.externalReaction.count({ where: { source, externalId } });
    },

    async countLikesFor(items) {
      const counts = new Map<string, number>();
      if (!items.length) return counts;
      const grouped = await client.externalReaction.groupBy({
        by: ["source", "externalId"],
        where: { OR: items.map((item) => ({ source: item.source, externalId: item.externalId })) },
        _count: { _all: true }
      });
      for (const row of grouped) {
        counts.set(keyOf(row.source, row.externalId), row._count._all);
      }
      return counts;
    },

    async likedAmong(items, userId) {
      const set = new Set<string>();
      if (!items.length) return set;
      const rows = await client.externalReaction.findMany({
        where: {
          userId,
          OR: items.map((item) => ({ source: item.source, externalId: item.externalId }))
        },
        select: { source: true, externalId: true }
      });
      for (const row of rows) set.add(keyOf(row.source, row.externalId));
      return set;
    },

    async bookmark(source, externalId, userId, meta) {
      await client.externalBookmark.upsert({
        where: { source_externalId_userId: { source, externalId, userId } },
        update: {
          ...(meta?.title !== undefined ? { title: meta.title } : {}),
          ...(meta?.url !== undefined ? { url: meta.url } : {}),
          ...(meta?.thumbnailUrl !== undefined ? { thumbnailUrl: meta.thumbnailUrl } : {})
        },
        create: {
          source,
          externalId,
          userId,
          title: meta?.title ?? null,
          url: meta?.url ?? null,
          thumbnailUrl: meta?.thumbnailUrl ?? null
        }
      });
    },

    async unbookmark(source, externalId, userId) {
      await client.externalBookmark.deleteMany({ where: { source, externalId, userId } });
    },

    async hasBookmarked(source, externalId, userId) {
      const row = await client.externalBookmark.findUnique({
        where: { source_externalId_userId: { source, externalId, userId } },
        select: { id: true }
      });
      return Boolean(row);
    },

    async bookmarkedAmong(items, userId) {
      const set = new Set<string>();
      if (!items.length) return set;
      const rows = await client.externalBookmark.findMany({
        where: {
          userId,
          OR: items.map((item) => ({ source: item.source, externalId: item.externalId }))
        },
        select: { source: true, externalId: true }
      });
      for (const row of rows) set.add(keyOf(row.source, row.externalId));
      return set;
    },

    async listBookmarks(userId, limit): Promise<ExternalBookmarkRecord[]> {
      const rows = await client.externalBookmark.findMany({
        where: { userId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit
      });
      return rows.map((row) => ({
        source: row.source as ExternalSourceDb,
        externalId: row.externalId,
        title: row.title,
        url: row.url,
        thumbnailUrl: row.thumbnailUrl,
        createdAt: toIso(row.createdAt)
      }));
    },

    async createComment(input): Promise<VyzuExternalComment | null> {
      if (input.parentId) {
        const parent = await client.externalComment.findFirst({
          where: {
            id: input.parentId,
            source: input.source,
            externalId: input.externalId,
            deletedAt: null
          },
          select: { id: true }
        });
        if (!parent) return null;
      }
      const row = await client.externalComment.create({
        data: {
          source: input.source,
          externalId: input.externalId,
          authorId: input.authorId,
          parentId: input.parentId,
          body: input.body
        },
        include: { author: { select: { id: true, username: true, displayName: true } } }
      });
      return {
        id: row.id,
        source: row.source as ExternalSourceDb,
        externalId: row.externalId,
        parentId: row.parentId,
        body: row.body,
        createdAt: toIso(row.createdAt),
        author: {
          id: row.author.id,
          username: row.author.username,
          displayName: row.author.displayName,
          avatarUrl: null
        }
      };
    },

    async listComments(source, externalId) {
      const rows = await client.externalComment.findMany({
        where: { source, externalId, deletedAt: null },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 120,
        include: { author: { select: { id: true, username: true, displayName: true } } }
      });
      return rows.map((row) => ({
        id: row.id,
        source: row.source as ExternalSourceDb,
        externalId: row.externalId,
        parentId: row.parentId,
        body: row.body,
        createdAt: toIso(row.createdAt),
        author: {
          id: row.author.id,
          username: row.author.username,
          displayName: row.author.displayName,
          avatarUrl: null
        }
      }));
    },

    async countComments(source, externalId) {
      return client.externalComment.count({ where: { source, externalId, deletedAt: null } });
    },

    async findComment(source, externalId, commentId) {
      const row = await client.externalComment.findFirst({
        where: { id: commentId, source, externalId, deletedAt: null },
        select: { id: true, parentId: true }
      });
      return row ?? null;
    },

    async softDeleteComment(commentId, authorId) {
      const result = await client.externalComment.updateMany({
        where: { id: commentId, authorId, deletedAt: null },
        data: { deletedAt: new Date() }
      });
      return result.count > 0;
    }
  };
}

export const prismaExternalInteractionStore: ExternalInteractionStore = createPrismaExternalInteractionStore();
