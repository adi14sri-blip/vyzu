-- Permanent / temporary user numbering (SN -> PN) with an atomic sequence counter.

CREATE TYPE "UserNumberStatus" AS ENUM ('PENDING_SN', 'PERMANENT_PN');

ALTER TABLE "User"
  ADD COLUMN "permanentNumber" INTEGER,
  ADD COLUMN "searchNumber" VARCHAR(8),
  ADD COLUMN "searchNumberIssuedAt" TIMESTAMPTZ(6),
  ADD COLUMN "searchNumberExpiresAt" TIMESTAMPTZ(6),
  ADD COLUMN "numberStatus" "UserNumberStatus" NOT NULL DEFAULT 'PENDING_SN',
  ADD COLUMN "lastSeenAt" TIMESTAMPTZ(6);

CREATE UNIQUE INDEX "User_permanentNumber_key" ON "User"("permanentNumber");
CREATE UNIQUE INDEX "User_searchNumber_key" ON "User"("searchNumber");

CREATE TABLE "SystemCounter" (
  "key" VARCHAR(64) NOT NULL,
  "value" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "SystemCounter_pkey" PRIMARY KEY ("key")
);

-- Backfill existing accounts sequentially by signup order so early users keep
-- the smallest Permanent Numbers (1, 2, 3, ...).
WITH ordered AS (
  SELECT "id", ROW_NUMBER() OVER (ORDER BY "createdAt" ASC, "id" ASC) AS rn
  FROM "User"
)
UPDATE "User" AS u
SET "permanentNumber" = ordered.rn,
    "numberStatus" = 'PERMANENT_PN'
FROM ordered
WHERE u."id" = ordered."id";

-- Seed the monotonic counter at the highest assigned Permanent Number so the
-- very next promoted account continues the sequence without collisions.
INSERT INTO "SystemCounter" ("key", "value")
VALUES ('USER_PN', COALESCE((SELECT MAX("permanentNumber") FROM "User"), 0))
ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value";
