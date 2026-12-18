import "../src/config";
import { AuthProvider, Audience, ConversationKind, GroupMode, GroupVisibility, ListingStatus, PostKind } from "@prisma/client";
import bcrypt from "bcryptjs";
import { prisma } from "../src/db";

const demoUsers = [
  { username: "maya.creates", displayName: "Maya Chen", email: "maya@vyzu.local", bio: "Design, motion, and tiny daily joys.", isCreator: true },
  { username: "jordan.trails", displayName: "Jordan Lee", email: "jordan@vyzu.local", bio: "Weekend trails and good coffee.", isCreator: false },
  { username: "sam.cooks", displayName: "Sam Rivera", email: "sam@vyzu.local", bio: "Cooking something new every week.", isCreator: true }
];

async function seed() {
  const passwordHash = await bcrypt.hash("VyzuDemo!2026", 12);
  const users = [];
  for (const record of demoUsers) {
    const user = await prisma.user.upsert({
      where: { username: record.username },
      update: { displayName: record.displayName, bio: record.bio, isCreator: record.isCreator },
      create: {
        ...record,
        isVerified: record.isCreator,
        identities: {
          create: {
            provider: AuthProvider.EMAIL,
            providerSubject: record.email,
            passwordHash
          }
        },
        settings: { create: {} }
      }
    });
    await prisma.authIdentity.upsert({
      where: { provider_providerSubject: { provider: AuthProvider.EMAIL, providerSubject: record.email } },
      update: { passwordHash },
      create: { userId: user.id, provider: AuthProvider.EMAIL, providerSubject: record.email, passwordHash }
    });
    users.push(user);
  }
  const [maya, jordan, sam] = users;
  if (!maya || !jordan || !sam) throw new Error("Demo user creation did not complete");

  await prisma.follow.createMany({
    data: [
      { followerId: maya.id, followingId: jordan.id },
      { followerId: maya.id, followingId: sam.id },
      { followerId: jordan.id, followingId: maya.id },
      { followerId: sam.id, followingId: maya.id }
    ],
    skipDuplicates: true
  });

  const topics = await Promise.all([
    prisma.topic.upsert({ where: { slug: "design" }, update: {}, create: { slug: "design", label: "Design" } }),
    prisma.topic.upsert({ where: { slug: "food" }, update: {}, create: { slug: "food", label: "Food" } }),
    prisma.topic.upsert({ where: { slug: "outdoors" }, update: {}, create: { slug: "outdoors", label: "Outdoors" } })
  ]);
  await prisma.userTopicInterest.createMany({
    data: [
      { userId: maya.id, topicId: topics[0]!.id, weight: 1.4 },
      { userId: maya.id, topicId: topics[1]!.id, weight: 1.1 },
      { userId: jordan.id, topicId: topics[2]!.id, weight: 1.5 }
    ],
    skipDuplicates: true
  });

  const posts = [];
  const postRecords = [
    { authorId: maya.id, kind: PostKind.TEXT, caption: "A little color goes a long way. What are you making this week?", audience: Audience.PUBLIC },
    { authorId: jordan.id, kind: PostKind.TEXT, caption: "Found a quiet trail just outside the city. Leaving this here for your next reset.", audience: Audience.PUBLIC },
    { authorId: sam.id, kind: PostKind.TEXT, caption: "Sunday dinner: crispy tofu, sesame greens, and a very good chili crunch.", audience: Audience.PUBLIC }
  ];
  for (let index = 0; index < postRecords.length; index += 1) {
    const record = postRecords[index]!;
    const post = await prisma.post.findFirst({
      where: { authorId: record.authorId, caption: record.caption },
      select: { id: true }
    });
    posts.push(post ?? await prisma.post.create({
      data: { ...record, publishedAt: new Date(Date.now() - index * 45 * 60_000) }
    }));
  }

  const group = await prisma.group.upsert({
    where: { slug: "creative-corners" },
    update: {},
    create: {
      ownerId: maya.id,
      name: "Creative Corners",
      slug: "creative-corners",
      description: "A welcoming place to share works in progress and thoughtful feedback.",
      visibility: GroupVisibility.PUBLIC,
      mode: GroupMode.FORUM,
      members: {
        create: [
          { userId: maya.id, role: "OWNER" },
          { userId: jordan.id, role: "MEMBER" },
          { userId: sam.id, role: "MEMBER" }
        ]
      },
      topics: { create: { topicId: topics[0]!.id } }
    }
  });
  await prisma.groupMember.createMany({
    data: [{ groupId: group.id, userId: jordan.id }, { groupId: group.id, userId: sam.id }],
    skipDuplicates: true
  });
  await prisma.post.updateMany({ where: { id: posts[0]!.id, groupId: null }, data: { groupId: group.id } });

  const listing = await prisma.listing.findFirst({ where: { sellerId: jordan.id, title: "Film camera in great condition" } });
  if (!listing) {
    await prisma.listing.create({
      data: {
        sellerId: jordan.id,
        title: "Film camera in great condition",
        description: "A reliable 35mm point-and-shoot, tested and ready for its next owner.",
        category: "Electronics",
        price: "85.00",
        currency: "USD",
        status: ListingStatus.ACTIVE,
        locationName: "Oakland, CA",
        locationLat: 37.8044,
        locationLng: -122.2712
      }
    });
  }

  const event = await prisma.event.findFirst({ where: { hostId: sam.id, title: "Sunday supper club" } });
  if (!event) {
    await prisma.event.create({
      data: {
        hostId: sam.id,
        title: "Sunday supper club",
        description: "Bring a dish or just bring your appetite.",
        startsAt: new Date(Date.now() + 7 * 24 * 60 * 60_000),
        locationName: "Oakland, CA",
        locationLat: 37.8044,
        locationLng: -122.2712,
        rsvps: { create: [{ userId: maya.id, status: "INTERESTED" }, { userId: jordan.id, status: "GOING" }] }
      }
    });
  }

  const conversation = await prisma.conversation.findFirst({
    where: { kind: ConversationKind.GROUP, title: "Weekend plans" },
    select: { id: true }
  });
  if (!conversation) {
    await prisma.conversation.create({
      data: {
        kind: ConversationKind.GROUP,
        title: "Weekend plans",
        createdById: maya.id,
        members: {
          create: [{ userId: maya.id }, { userId: jordan.id }, { userId: sam.id }]
        },
        messages: {
          create: [
            { senderId: maya.id, body: "Anyone up for the supper club next Sunday?" },
            { senderId: jordan.id, body: "I'm in. I'll bring something from the market." }
          ]
        }
      }
    });
  }

  await prisma.note.upsert({
    where: { id: "seed-maya-note" },
    update: {},
    create: {
      id: "seed-maya-note",
      userId: maya.id,
      body: "Currently sketching ✍️",
      expiresAt: new Date(Date.now() + 24 * 60 * 60_000)
    }
  });

  // Wallets for all demo users
  await Promise.all([
    prisma.wallet.upsert({
      where: { userId: maya.id },
      update: {},
      create: { userId: maya.id, balance: 1280, streakCount: 5, auraLevel: 3, auraXp: 240 }
    }),
    prisma.wallet.upsert({
      where: { userId: jordan.id },
      update: {},
      create: { userId: jordan.id, balance: 640, streakCount: 2, auraLevel: 2, auraXp: 90 }
    }),
    prisma.wallet.upsert({
      where: { userId: sam.id },
      update: {},
      create: { userId: sam.id, balance: 820, streakCount: 3, auraLevel: 2, auraXp: 130 }
    })
  ]);

  // Seed a Poll post
  const existingPollPost = await prisma.post.findFirst({
    where: { authorId: maya.id, kind: PostKind.POLL },
    select: { id: true }
  });
  if (!existingPollPost) {
    await prisma.post.create({
      data: {
        authorId: maya.id,
        kind: PostKind.POLL,
        audience: Audience.PUBLIC,
        caption: "Friday community vote: what should our next Vyzu Mini-Program drop be? ✨",
        publishedAt: new Date(Date.now() - 18 * 60_000),
        poll: {
          create: {
            question: "Pick our next Friday drop",
            endsAt: new Date(Date.now() + 3 * 24 * 60 * 60_000),
            options: {
              create: [
                { label: "Co-watch Synth Room", position: 0 },
                { label: "Group Split-Bill AI", position: 1 },
                { label: "Mystery Drift Map", position: 2 }
              ]
            }
          }
        }
      }
    });
  }

  // Seed Stories with interactive Poll sticker
  const mayaStory = await prisma.story.findFirst({
    where: { ownerId: maya.id, expiresAt: { gt: new Date() } },
    select: { id: true }
  });
  if (!mayaStory) {
    await prisma.story.create({
      data: {
        ownerId: maya.id,
        visibility: "EVERYONE",
        caption: "Late-night studio glow + color studies 🎨",
        expiresAt: new Date(Date.now() + 24 * 60 * 60_000),
        stickers: {
          create: {
            kind: "POLL",
            positionX: 0.5,
            positionY: 0.68,
            payload: { question: "Violet or Cyan accent?", options: ["Violet 💜", "Cyan 🩵"], votes: [14, 19] }
          }
        }
      }
    });
  }

  // Seed Telegram-style Broadcast Channel
  const channel = await prisma.broadcastChannel.findFirst({
    where: { ownerId: maya.id, name: "Vyzu Design Dispatch" },
    select: { id: true }
  });
  if (!channel) {
    await prisma.broadcastChannel.create({
      data: {
        ownerId: maya.id,
        name: "Vyzu Design Dispatch",
        description: "Behind-the-scenes motion drops, color palettes & early mini-program previews.",
        subscribers: {
          create: [{ userId: maya.id }, { userId: jordan.id }, { userId: sam.id }]
        },
        messages: {
          create: [
            { authorId: maya.id, body: "Welcome to Design Dispatch! Every week we share experimental UI shaders and studio notes." },
            { authorId: maya.id, body: "Quick channel poll: dark obsidian or frosted aurora for weekend themes?", poll: { question: "Weekend theme?", options: ["Obsidian", "Frosted Aurora"], votes: [22, 31] } }
          ]
        }
      }
    });
  }

  // Seed Active Live Room + PK Battle
  const liveRoom = await prisma.liveRoom.findFirst({
    where: { hostId: maya.id, status: "LIVE" },
    select: { id: true }
  });
  if (!liveRoom) {
    const createdRoom = await prisma.liveRoom.create({
      data: {
        hostId: maya.id,
        title: "Late Night Synth & Sketch Session",
        status: "LIVE",
        startedAt: new Date(Date.now() - 15 * 60_000),
        messages: {
          create: [
            { senderId: jordan.id, body: "Love the ambient beat tonight!" },
            { senderId: sam.id, body: "Sending good vibes from the kitchen 🔥" }
          ]
        }
      }
    });
    await prisma.livePkBattle.create({
      data: {
        roomId: createdRoom.id,
        challengerId: maya.id,
        opponentId: sam.id,
        startsAt: new Date(Date.now() - 2 * 60_000),
        endsAt: new Date(Date.now() + 10 * 60_000),
        challengerScore: 340,
        opponentScore: 295
      }
    });
  }

  // Seed Drift Bottles
  const bottleCount = await prisma.driftBottle.count();
  if (bottleCount === 0) {
    await prisma.driftBottle.createMany({
      data: [
        { authorId: jordan.id, mood: "Calm", message: "What's one small thing that made you smile today? Leave a reply before tossing it back.", isAnonymous: true },
        { authorId: sam.id, mood: "Inspired", message: "Trying a midnight ramen recipe with roasted garlic oil. Drop your secret ingredient!", isAnonymous: false }
      ]
    });
  }

  // Seed Vibe Pulses
  const pulseCount = await prisma.vibePulse.count({ where: { expiresAt: { gt: new Date() } } });
  if (pulseCount === 0) {
    await prisma.vibePulse.createMany({
      data: [
        { userId: maya.id, emoji: "🎨", label: "In the zone", activity: "Designing motion cards", sparkCount: 7, expiresAt: new Date(Date.now() + 2 * 60 * 60_000) },
        { userId: jordan.id, emoji: "☕️", label: "Slow coffee", activity: "Exploring Oakland trails", sparkCount: 4, expiresAt: new Date(Date.now() + 2 * 60 * 60_000) },
        { userId: sam.id, emoji: "🍜", label: "Cooking", activity: "Testing chili oil batch #4", sparkCount: 9, expiresAt: new Date(Date.now() + 2 * 60 * 60_000) }
      ]
    });
  }

  // Seed CreatorDailyMetric for Maya
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  await prisma.creatorDailyMetric.upsert({
    where: { userId_date: { userId: maya.id, date: today } },
    update: {},
    create: {
      userId: maya.id,
      date: today,
      views: BigInt(24800),
      qualifiedViews: BigInt(8200),
      averageWatchMs: 12400,
      completionRate: 0.68,
      shareRate: 0.14,
      skipRate: 0.19,
      estimatedEarnings: "142.5000"
    }
  });

  console.info("Seed complete. Demo login: maya@vyzu.local / VyzuDemo!2026");
}

seed()
  .catch((error: unknown) => {
    console.error("Seed failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => prisma.$disconnect());
