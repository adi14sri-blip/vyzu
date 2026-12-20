-- Native in-app Likes, Comments and Bookmarks for external (PeerTube/Bluesky/Open Web) items.

CREATE TYPE "ExternalSource" AS ENUM ('PEERTUBE', 'BLUESKY', 'OPEN_WEB');

CREATE TABLE "ExternalReaction" (
  "id" TEXT NOT NULL,
  "source" "ExternalSource" NOT NULL,
  "externalId" VARCHAR(200) NOT NULL,
  "userId" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ExternalReaction_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ExternalComment" (
  "id" TEXT NOT NULL,
  "source" "ExternalSource" NOT NULL,
  "externalId" VARCHAR(200) NOT NULL,
  "authorId" TEXT NOT NULL,
  "parentId" TEXT,
  "body" VARCHAR(1000) NOT NULL,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "deletedAt" TIMESTAMPTZ(6),
  CONSTRAINT "ExternalComment_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ExternalBookmark" (
  "id" TEXT NOT NULL,
  "source" "ExternalSource" NOT NULL,
  "externalId" VARCHAR(200) NOT NULL,
  "userId" TEXT NOT NULL,
  "title" VARCHAR(300),
  "url" VARCHAR(600),
  "thumbnailUrl" VARCHAR(600),
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ExternalBookmark_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ExternalReaction_source_externalId_userId_key" ON "ExternalReaction"("source", "externalId", "userId");
CREATE INDEX "ExternalReaction_source_externalId_idx" ON "ExternalReaction"("source", "externalId");
CREATE INDEX "ExternalReaction_userId_createdAt_idx" ON "ExternalReaction"("userId", "createdAt");

CREATE INDEX "ExternalComment_source_externalId_createdAt_idx" ON "ExternalComment"("source", "externalId", "createdAt");
CREATE INDEX "ExternalComment_authorId_createdAt_idx" ON "ExternalComment"("authorId", "createdAt");

CREATE UNIQUE INDEX "ExternalBookmark_source_externalId_userId_key" ON "ExternalBookmark"("source", "externalId", "userId");
CREATE INDEX "ExternalBookmark_userId_createdAt_idx" ON "ExternalBookmark"("userId", "createdAt");

ALTER TABLE "ExternalReaction" ADD CONSTRAINT "ExternalReaction_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ExternalComment" ADD CONSTRAINT "ExternalComment_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ExternalComment" ADD CONSTRAINT "ExternalComment_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "ExternalComment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ExternalBookmark" ADD CONSTRAINT "ExternalBookmark_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
