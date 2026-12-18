-- CreateEnum
CREATE TYPE "WalletTxKind" AS ENUM ('DAILY_CHECKIN', 'RED_PACKET_SEND', 'RED_PACKET_CLAIM', 'LIVE_GIFT_SEND', 'LIVE_GIFT_RECEIVE', 'TOP_UP', 'SPLIT_PAY');

-- CreateEnum
CREATE TYPE "DriftBottleStatus" AS ENUM ('FLOATING', 'PICKED', 'ARCHIVED');

-- AlterEnum
ALTER TYPE "MessageKind" ADD VALUE 'RED_PACKET';

-- AlterTable
ALTER TABLE "Message" ADD COLUMN     "redPacketId" TEXT;

-- CreateTable
CREATE TABLE "Wallet" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "balance" INTEGER NOT NULL DEFAULT 500,
    "streakCount" INTEGER NOT NULL DEFAULT 1,
    "auraLevel" INTEGER NOT NULL DEFAULT 1,
    "auraXp" INTEGER NOT NULL DEFAULT 20,
    "lastCheckInAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "Wallet_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WalletTransaction" (
    "id" TEXT NOT NULL,
    "walletId" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "kind" "WalletTxKind" NOT NULL,
    "description" VARCHAR(200) NOT NULL,
    "referenceId" VARCHAR(128),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WalletTransaction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RedPacket" (
    "id" TEXT NOT NULL,
    "senderId" TEXT NOT NULL,
    "conversationId" TEXT,
    "liveRoomId" TEXT,
    "blessing" VARCHAR(140) NOT NULL DEFAULT 'Wishing you joy and good fortune!',
    "totalAmount" INTEGER NOT NULL,
    "remainingAmount" INTEGER NOT NULL,
    "totalCount" INTEGER NOT NULL,
    "remainingCount" INTEGER NOT NULL,
    "isLuckySplit" BOOLEAN NOT NULL DEFAULT true,
    "expiresAt" TIMESTAMPTZ(6) NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RedPacket_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RedPacketClaim" (
    "id" TEXT NOT NULL,
    "redPacketId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "isLuckiest" BOOLEAN NOT NULL DEFAULT false,
    "claimedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RedPacketClaim_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DriftBottle" (
    "id" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "pickerId" TEXT,
    "mood" VARCHAR(40) NOT NULL,
    "message" VARCHAR(600) NOT NULL,
    "isAnonymous" BOOLEAN NOT NULL DEFAULT true,
    "status" "DriftBottleStatus" NOT NULL DEFAULT 'FLOATING',
    "pickedAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DriftBottle_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DriftBottleReply" (
    "id" TEXT NOT NULL,
    "bottleId" TEXT NOT NULL,
    "senderId" TEXT NOT NULL,
    "body" VARCHAR(500) NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DriftBottleReply_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MiniProgramUsage" (
    "userId" TEXT NOT NULL,
    "programId" VARCHAR(64) NOT NULL,
    "pinned" BOOLEAN NOT NULL DEFAULT false,
    "launchCount" INTEGER NOT NULL DEFAULT 1,
    "savedState" JSONB,
    "lastUsedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MiniProgramUsage_pkey" PRIMARY KEY ("userId","programId")
);

-- CreateTable
CREATE TABLE "VibePulse" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "emoji" VARCHAR(16) NOT NULL,
    "label" VARCHAR(60) NOT NULL,
    "activity" VARCHAR(80) NOT NULL,
    "sparkCount" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMPTZ(6) NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VibePulse_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Wallet_userId_key" ON "Wallet"("userId");

-- CreateIndex
CREATE INDEX "WalletTransaction_walletId_createdAt_idx" ON "WalletTransaction"("walletId", "createdAt");

-- CreateIndex
CREATE INDEX "RedPacket_conversationId_createdAt_idx" ON "RedPacket"("conversationId", "createdAt");

-- CreateIndex
CREATE INDEX "RedPacket_liveRoomId_createdAt_idx" ON "RedPacket"("liveRoomId", "createdAt");

-- CreateIndex
CREATE INDEX "RedPacketClaim_userId_claimedAt_idx" ON "RedPacketClaim"("userId", "claimedAt");

-- CreateIndex
CREATE UNIQUE INDEX "RedPacketClaim_redPacketId_userId_key" ON "RedPacketClaim"("redPacketId", "userId");

-- CreateIndex
CREATE INDEX "DriftBottle_status_createdAt_idx" ON "DriftBottle"("status", "createdAt");

-- CreateIndex
CREATE INDEX "DriftBottle_authorId_createdAt_idx" ON "DriftBottle"("authorId", "createdAt");

-- CreateIndex
CREATE INDEX "DriftBottle_pickerId_pickedAt_idx" ON "DriftBottle"("pickerId", "pickedAt");

-- CreateIndex
CREATE INDEX "DriftBottleReply_bottleId_createdAt_idx" ON "DriftBottleReply"("bottleId", "createdAt");

-- CreateIndex
CREATE INDEX "MiniProgramUsage_userId_pinned_lastUsedAt_idx" ON "MiniProgramUsage"("userId", "pinned", "lastUsedAt");

-- CreateIndex
CREATE INDEX "VibePulse_expiresAt_createdAt_idx" ON "VibePulse"("expiresAt", "createdAt");

-- CreateIndex
CREATE INDEX "VibePulse_userId_createdAt_idx" ON "VibePulse"("userId", "createdAt");

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_redPacketId_fkey" FOREIGN KEY ("redPacketId") REFERENCES "RedPacket"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Wallet" ADD CONSTRAINT "Wallet_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WalletTransaction" ADD CONSTRAINT "WalletTransaction_walletId_fkey" FOREIGN KEY ("walletId") REFERENCES "Wallet"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RedPacket" ADD CONSTRAINT "RedPacket_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RedPacket" ADD CONSTRAINT "RedPacket_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RedPacket" ADD CONSTRAINT "RedPacket_liveRoomId_fkey" FOREIGN KEY ("liveRoomId") REFERENCES "LiveRoom"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RedPacketClaim" ADD CONSTRAINT "RedPacketClaim_redPacketId_fkey" FOREIGN KEY ("redPacketId") REFERENCES "RedPacket"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RedPacketClaim" ADD CONSTRAINT "RedPacketClaim_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DriftBottle" ADD CONSTRAINT "DriftBottle_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DriftBottle" ADD CONSTRAINT "DriftBottle_pickerId_fkey" FOREIGN KEY ("pickerId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DriftBottleReply" ADD CONSTRAINT "DriftBottleReply_bottleId_fkey" FOREIGN KEY ("bottleId") REFERENCES "DriftBottle"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DriftBottleReply" ADD CONSTRAINT "DriftBottleReply_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MiniProgramUsage" ADD CONSTRAINT "MiniProgramUsage_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VibePulse" ADD CONSTRAINT "VibePulse_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
