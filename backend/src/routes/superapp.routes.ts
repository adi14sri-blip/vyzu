import { randomInt } from "node:crypto";
import { DriftBottleStatus, LiveRoomStatus, MessageKind, Prisma, WalletTxKind } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { getAuthenticatedUser } from "../auth";
import { prisma } from "../db";
import { HttpError } from "../errors";
import { emitRealtimeEvent } from "../notifications.service";

export const superappRouter = Router();

export const MINI_PROGRAMS_CATALOG = [
  {
    id: "split-bill",
    name: "AA Split Pay",
    tagline: "Split dinner, travel & group bills in seconds",
    category: "WeChat Pay",
    icon: "receipt-outline",
    colors: ["#7C3AED", "#4F46E5"] as const
  },
  {
    id: "mood-tarot",
    name: "Daily Vibe Tarot",
    tagline: "Draw today's aura card & share to Moments",
    category: "Lifestyle",
    icon: "sparkles-outline",
    colors: ["#EC4899", "#8B5CF6"] as const
  },
  {
    id: "focus-pod",
    name: "Co-Focus Studio",
    tagline: "25-minute deep work pod with streak XP",
    category: "Productivity",
    icon: "timer-outline",
    colors: ["#06B6D4", "#0284C7"] as const
  },
  {
    id: "party-wheel",
    name: "Squad Spin Wheel",
    tagline: "Settle where to eat or what to watch next",
    category: "Social",
    icon: "aperture-outline",
    colors: ["#F97316", "#E11D48"] as const
  },
  {
    id: "creator-tip",
    name: "Creator Tip Jar",
    tagline: "Instant micro-tips & digital merch perks",
    category: "Creator",
    icon: "gift-outline",
    colors: ["#10B981", "#0D9488"] as const
  }
];

async function ensureWallet(userId: string) {
  return prisma.wallet.upsert({
    where: { userId },
    update: {},
    create: { userId, balance: 500, streakCount: 1, auraLevel: 1, auraXp: 20 }
  });
}

function computeAuraLevel(xp: number) {
  return Math.max(1, Math.floor(xp / 100) + 1);
}

superappRouter.get("/wallet", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const wallet = await ensureWallet(user.id);
  const transactions = await prisma.walletTransaction.findMany({
    where: { walletId: wallet.id },
    orderBy: { createdAt: "desc" },
    take: 25
  });
  const checkedInToday = wallet.lastCheckInAt
    ? wallet.lastCheckInAt.toISOString().slice(0, 10) === new Date().toISOString().slice(0, 10)
    : false;
  response.json({ wallet, transactions, checkedInToday });
});

superappRouter.post("/checkin", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const wallet = await ensureWallet(user.id);
  const todayKey = new Date().toISOString().slice(0, 10);
  const lastKey = wallet.lastCheckInAt?.toISOString().slice(0, 10);
  if (lastKey === todayKey) {
    response.json({
      alreadyCheckedIn: true,
      rewardCoins: 0,
      rewardXp: 0,
      wallet
    });
    return;
  }

  const yesterdayKey = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const nextStreak = lastKey === yesterdayKey ? wallet.streakCount + 1 : 1;
  const rewardCoins = Math.min(120, 25 + nextStreak * 5);
  const rewardXp = 35;
  const nextXp = wallet.auraXp + rewardXp;

  const updated = await prisma.$transaction(async (tx) => {
    const nextWallet = await tx.wallet.update({
      where: { id: wallet.id },
      data: {
        balance: { increment: rewardCoins },
        streakCount: nextStreak,
        auraXp: nextXp,
        auraLevel: computeAuraLevel(nextXp),
        lastCheckInAt: new Date()
      }
    });
    await tx.walletTransaction.create({
      data: {
        walletId: wallet.id,
        amount: rewardCoins,
        kind: WalletTxKind.DAILY_CHECKIN,
        description: `Day ${nextStreak} Vibe Streak Check-in`
      }
    });
    return nextWallet;
  });

  response.status(201).json({
    alreadyCheckedIn: false,
    rewardCoins,
    rewardXp,
    wallet: updated
  });
});

superappRouter.post("/wallet/topup", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { amount } = z.object({ amount: z.number().int().min(10).max(1000) }).parse(request.body);
  const wallet = await ensureWallet(user.id);
  const updated = await prisma.$transaction(async (tx) => {
    const nextWallet = await tx.wallet.update({
      where: { id: wallet.id },
      data: { balance: { increment: amount } }
    });
    await tx.walletTransaction.create({
      data: {
        walletId: wallet.id,
        amount,
        kind: WalletTxKind.TOP_UP,
        description: `Vyzu Pay Wallet Top-up (+${amount} coins)`
      }
    });
    return nextWallet;
  });
  response.status(201).json({ wallet: updated });
});

superappRouter.post("/red-packets", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const input = z.object({
    conversationId: z.string().min(1).optional(),
    liveRoomId: z.string().min(1).optional(),
    totalAmount: z.number().int().min(1).max(10_000),
    totalCount: z.number().int().min(1).max(50).default(5),
    blessing: z.string().trim().min(1).max(140).default("Wishing you joy and good fortune!"),
    isLuckySplit: z.boolean().default(true)
  }).refine((val) => val.totalAmount >= val.totalCount, {
    message: "Total coins must be at least equal to packet count"
  }).parse(request.body);

  if (input.conversationId) {
    const member = await prisma.conversationMember.findUnique({
      where: { conversationId_userId: { conversationId: input.conversationId, userId: user.id } },
      select: { userId: true }
    });
    if (!member) throw new HttpError(403, "Not a member of this conversation");
  }
  if (input.liveRoomId) {
    const room = await prisma.liveRoom.findFirst({
      where: { id: input.liveRoomId, status: LiveRoomStatus.LIVE },
      select: { id: true }
    });
    if (!room) throw new HttpError(404, "Live room not found");
  }

  const wallet = await ensureWallet(user.id);
  if (wallet.balance < input.totalAmount) {
    throw new HttpError(409, "Insufficient Vyzu Coins. Top up or check in for daily coins.");
  }

  const result = await prisma.$transaction(async (tx) => {
    const debited = await tx.wallet.updateMany({
      where: { id: wallet.id, balance: { gte: input.totalAmount } },
      data: {
        balance: { decrement: input.totalAmount },
        auraXp: { increment: 20 },
        auraLevel: computeAuraLevel(wallet.auraXp + 20)
      }
    });
    if (debited.count !== 1) throw new HttpError(409, "Insufficient Vyzu Coins");

    const packet = await tx.redPacket.create({
      data: {
        senderId: user.id,
        conversationId: input.conversationId ?? null,
        liveRoomId: input.liveRoomId ?? null,
        blessing: input.blessing,
        totalAmount: input.totalAmount,
        remainingAmount: input.totalAmount,
        totalCount: input.totalCount,
        remainingCount: input.totalCount,
        isLuckySplit: input.isLuckySplit,
        expiresAt: new Date(Date.now() + 24 * 60 * 60_000)
      },
      include: {
        sender: { select: { id: true, username: true, displayName: true } }
      }
    });

    await tx.walletTransaction.create({
      data: {
        walletId: wallet.id,
        amount: -input.totalAmount,
        kind: WalletTxKind.RED_PACKET_SEND,
        description: `Sent Lucky Red Packet: "${input.blessing}"`,
        referenceId: packet.id
      }
    });

    let message = null;
    if (input.conversationId) {
      message = await tx.message.create({
        data: {
          conversationId: input.conversationId,
          senderId: user.id,
          kind: MessageKind.RED_PACKET,
          body: input.blessing,
          redPacketId: packet.id
        },
        include: {
          redPacket: {
            include: {
              sender: { select: { id: true, username: true, displayName: true } },
              claims: { include: { user: { select: { id: true, username: true, displayName: true } } } }
            }
          }
        }
      });
      await tx.conversation.update({ where: { id: input.conversationId }, data: { updatedAt: new Date() } });
    }
    return { packet, message };
  });

  if (input.conversationId && result.message) {
    emitRealtimeEvent(`conversation:${input.conversationId}`, "message:new", result.message);
  }
  if (input.liveRoomId) {
    emitRealtimeEvent(`live:${input.liveRoomId}`, "live:redpacket", result.packet);
  }

  response.status(201).json(result);
});

superappRouter.get("/red-packets/:packetId", async (request, response) => {
  getAuthenticatedUser(request);
  const { packetId } = z.object({ packetId: z.string().min(1) }).parse(request.params);
  const packet = await prisma.redPacket.findUnique({
    where: { id: packetId },
    include: {
      sender: { select: { id: true, username: true, displayName: true } },
      claims: {
        orderBy: { claimedAt: "asc" },
        include: { user: { select: { id: true, username: true, displayName: true } } }
      }
    }
  });
  if (!packet) throw new HttpError(404, "Red packet not found");
  response.json({ packet });
});

superappRouter.post("/red-packets/:packetId/claim", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { packetId } = z.object({ packetId: z.string().min(1) }).parse(request.params);
  const wallet = await ensureWallet(user.id);

  const outcome = await prisma.$transaction(async (tx) => {
    const packet = await tx.redPacket.findUnique({ where: { id: packetId } });
    if (!packet) throw new HttpError(404, "Red packet not found");
    if (packet.expiresAt <= new Date()) throw new HttpError(410, "Red packet has expired");

    const existing = await tx.redPacketClaim.findUnique({
      where: { redPacketId_userId: { redPacketId: packetId, userId: user.id } },
      include: { user: { select: { id: true, username: true, displayName: true } } }
    });
    if (existing) {
      const fullPacket = await tx.redPacket.findUniqueOrThrow({
        where: { id: packetId },
        include: {
          sender: { select: { id: true, username: true, displayName: true } },
          claims: { include: { user: { select: { id: true, username: true, displayName: true } } } }
        }
      });
      return { alreadyClaimed: true, claim: existing, packet: fullPacket };
    }

    if (packet.remainingCount <= 0 || packet.remainingAmount <= 0) {
      throw new HttpError(409, "All lucky packets have been claimed");
    }

    let claimAmount: number;
    if (packet.remainingCount === 1) {
      claimAmount = packet.remainingAmount;
    } else if (!packet.isLuckySplit) {
      claimAmount = Math.floor(packet.remainingAmount / packet.remainingCount);
    } else {
      const maxAllow = Math.max(1, Math.floor((packet.remainingAmount / packet.remainingCount) * 2) - 1);
      const safeMax = Math.min(maxAllow, packet.remainingAmount - (packet.remainingCount - 1));
      claimAmount = safeMax <= 1 ? 1 : randomInt(1, safeMax + 1);
    }

    const updatedPacket = await tx.redPacket.updateMany({
      where: {
        id: packetId,
        remainingCount: packet.remainingCount,
        remainingAmount: packet.remainingAmount
      },
      data: {
        remainingCount: { decrement: 1 },
        remainingAmount: { decrement: claimAmount }
      }
    });
    if (updatedPacket.count !== 1) {
      throw new HttpError(409, "Another friend just opened this packet, try again!");
    }

    const claim = await tx.redPacketClaim.create({
      data: { redPacketId: packetId, userId: user.id, amount: claimAmount },
      include: { user: { select: { id: true, username: true, displayName: true } } }
    });

    await tx.wallet.update({
      where: { id: wallet.id },
      data: {
        balance: { increment: claimAmount },
        auraXp: { increment: 10 },
        auraLevel: computeAuraLevel(wallet.auraXp + 10)
      }
    });
    await tx.walletTransaction.create({
      data: {
        walletId: wallet.id,
        amount: claimAmount,
        kind: WalletTxKind.RED_PACKET_CLAIM,
        description: `Opened Lucky Red Packet (+${claimAmount} coins)`,
        referenceId: packetId
      }
    });

    if (packet.remainingCount - 1 === 0) {
      const allClaims = await tx.redPacketClaim.findMany({
        where: { redPacketId: packetId },
        orderBy: [{ amount: "desc" }, { claimedAt: "asc" }]
      });
      if (allClaims[0]) {
        await tx.redPacketClaim.update({
          where: { id: allClaims[0].id },
          data: { isLuckiest: true }
        });
      }
    }

    const fullPacket = await tx.redPacket.findUniqueOrThrow({
      where: { id: packetId },
      include: {
        sender: { select: { id: true, username: true, displayName: true } },
        claims: {
          orderBy: { claimedAt: "asc" },
          include: { user: { select: { id: true, username: true, displayName: true } } }
        }
      }
    });
    return { alreadyClaimed: false, claim, packet: fullPacket };
  });

  response.json(outcome);
});

superappRouter.get("/mini-programs", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const usages = await prisma.miniProgramUsage.findMany({ where: { userId: user.id } });
  const usageMap = new Map(usages.map((usage) => [usage.programId, usage]));
  const items = MINI_PROGRAMS_CATALOG.map((program) => {
    const usage = usageMap.get(program.id);
    return {
      ...program,
      pinned: usage?.pinned ?? false,
      launchCount: usage?.launchCount ?? 0,
      savedState: usage?.savedState ?? null,
      lastUsedAt: usage?.lastUsedAt ?? null
    };
  });
  response.json({ items });
});

superappRouter.post("/mini-programs/:programId/launch", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { programId } = z.object({ programId: z.string().min(1).max(64) }).parse(request.params);
  if (!MINI_PROGRAMS_CATALOG.some((program) => program.id === programId)) {
    throw new HttpError(404, "Mini-program not found");
  }
  const input = z.object({ savedState: z.record(z.string(), z.unknown()).optional() }).parse(request.body ?? {});
  const usage = await prisma.miniProgramUsage.upsert({
    where: { userId_programId: { userId: user.id, programId } },
    create: {
      userId: user.id,
      programId,
      launchCount: 1,
      ...(input.savedState ? { savedState: input.savedState as Prisma.InputJsonValue } : {})
    },
    update: {
      launchCount: { increment: 1 },
      lastUsedAt: new Date(),
      ...(input.savedState ? { savedState: input.savedState as Prisma.InputJsonValue } : {})
    }
  });
  response.json({ usage });
});

superappRouter.put("/mini-programs/:programId/pin", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { programId } = z.object({ programId: z.string().min(1).max(64) }).parse(request.params);
  if (!MINI_PROGRAMS_CATALOG.some((program) => program.id === programId)) {
    throw new HttpError(404, "Mini-program not found");
  }
  const existing = await prisma.miniProgramUsage.findUnique({
    where: { userId_programId: { userId: user.id, programId } }
  });
  const usage = await prisma.miniProgramUsage.upsert({
    where: { userId_programId: { userId: user.id, programId } },
    create: { userId: user.id, programId, pinned: true, launchCount: 0 },
    update: { pinned: !(existing?.pinned ?? false) }
  });
  response.json({ usage });
});

superappRouter.get("/bottles/mine", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const items = await prisma.driftBottle.findMany({
    where: { OR: [{ authorId: user.id }, { pickerId: user.id }] },
    orderBy: { createdAt: "desc" },
    take: 30,
    include: {
      author: { select: { id: true, username: true, displayName: true } },
      replies: {
        orderBy: { createdAt: "asc" },
        include: { sender: { select: { id: true, username: true, displayName: true } } }
      }
    }
  });
  response.json({
    items: items.map((bottle) => ({
      ...bottle,
      author: bottle.isAnonymous && bottle.authorId !== user.id
        ? { id: "anonymous", username: "drifter", displayName: "Ocean Drifter" }
        : bottle.author
    }))
  });
});

superappRouter.post("/bottles", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const input = z.object({
    mood: z.string().trim().min(1).max(40),
    message: z.string().trim().min(2).max(600),
    isAnonymous: z.boolean().default(true)
  }).parse(request.body);
  const bottle = await prisma.driftBottle.create({
    data: {
      authorId: user.id,
      mood: input.mood,
      message: input.message,
      isAnonymous: input.isAnonymous
    }
  });
  response.status(201).json({ bottle });
});

superappRouter.post("/bottles/fish", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const floating = await prisma.driftBottle.findMany({
    where: { status: DriftBottleStatus.FLOATING, authorId: { not: user.id } },
    take: 20,
    include: {
      author: { select: { id: true, username: true, displayName: true } },
      replies: { include: { sender: { select: { id: true, username: true, displayName: true } } } }
    }
  });
  if (!floating.length) {
    response.json({ bottle: null });
    return;
  }
  const picked = floating[randomInt(0, floating.length)]!;
  const updated = await prisma.driftBottle.update({
    where: { id: picked.id },
    data: { status: DriftBottleStatus.PICKED, pickerId: user.id, pickedAt: new Date() },
    include: {
      author: { select: { id: true, username: true, displayName: true } },
      replies: { include: { sender: { select: { id: true, username: true, displayName: true } } } }
    }
  });
  response.json({
    bottle: {
      ...updated,
      author: updated.isAnonymous ? { id: "anonymous", username: "drifter", displayName: "Ocean Drifter" } : updated.author
    }
  });
});

superappRouter.post("/bottles/:bottleId/reply", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { bottleId } = z.object({ bottleId: z.string().min(1) }).parse(request.params);
  const { body } = z.object({ body: z.string().trim().min(1).max(500) }).parse(request.body);
  const bottle = await prisma.driftBottle.findUnique({ where: { id: bottleId } });
  if (!bottle) throw new HttpError(404, "Drift bottle not found");
  const reply = await prisma.driftBottleReply.create({
    data: { bottleId, senderId: user.id, body },
    include: { sender: { select: { id: true, username: true, displayName: true } } }
  });
  response.status(201).json({ reply });
});

superappRouter.get("/qr/me", (request, response) => {
  const user = getAuthenticatedUser(request);
  response.json({
    qrCode: `vyzu://u/${user.username}`,
    username: user.username
  });
});

superappRouter.post("/qr/resolve", async (request, response) => {
  const viewer = getAuthenticatedUser(request);
  const { code } = z.object({ code: z.string().trim().min(1).max(200) }).parse(request.body);
  const username = code.replace(/^vyzu:\/\/u\//i, "").replace(/^@/, "").trim().toLowerCase();
  const target = await prisma.user.findFirst({
    where: { username, deletedAt: null },
    select: { id: true, username: true, displayName: true, bio: true, isVerified: true }
  });
  if (!target) throw new HttpError(404, "No Vyzu profile matched that code");
  const follow = await prisma.follow.findUnique({
    where: { followerId_followingId: { followerId: viewer.id, followingId: target.id } },
    select: { status: true }
  });
  response.json({
    profile: {
      ...target,
      isFollowing: follow?.status === "ACCEPTED"
    }
  });
});

superappRouter.post("/radar/shake", async (request, response) => {
  const viewer = getAuthenticatedUser(request);
  const [creators, liveRooms, events] = await Promise.all([
    prisma.user.findMany({
      where: { id: { not: viewer.id }, deletedAt: null, isPrivate: false },
      take: 6,
      orderBy: { updatedAt: "desc" },
      select: { id: true, username: true, displayName: true, bio: true, isVerified: true }
    }),
    prisma.liveRoom.findMany({
      where: { status: LiveRoomStatus.LIVE },
      take: 3,
      include: { host: { select: { id: true, username: true, displayName: true } } }
    }),
    prisma.event.findMany({
      where: { startsAt: { gte: new Date() } },
      take: 3,
      orderBy: { startsAt: "asc" }
    })
  ]);
  response.json({ creators, liveRooms, events });
});

superappRouter.get("/pulses", async (_request, response) => {
  const items = await prisma.vibePulse.findMany({
    where: { expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" },
    take: 25,
    include: { user: { select: { id: true, username: true, displayName: true, isVerified: true } } }
  });
  response.json({ items });
});

superappRouter.post("/pulses", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const input = z.object({
    emoji: z.string().trim().min(1).max(16),
    label: z.string().trim().min(1).max(60),
    activity: z.string().trim().min(1).max(80)
  }).parse(request.body);
  const pulse = await prisma.vibePulse.create({
    data: {
      userId: user.id,
      emoji: input.emoji,
      label: input.label,
      activity: input.activity,
      expiresAt: new Date(Date.now() + 2 * 60 * 60_000)
    },
    include: { user: { select: { id: true, username: true, displayName: true, isVerified: true } } }
  });
  response.status(201).json({ pulse });
});

superappRouter.post("/pulses/:pulseId/spark", async (request, response) => {
  getAuthenticatedUser(request);
  const { pulseId } = z.object({ pulseId: z.string().min(1) }).parse(request.params);
  const pulse = await prisma.vibePulse.update({
    where: { id: pulseId },
    data: { sparkCount: { increment: 1 } },
    include: { user: { select: { id: true, username: true, displayName: true, isVerified: true } } }
  });
  response.json({ pulse });
});
