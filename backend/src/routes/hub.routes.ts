import { EventRsvpStatus, GroupMode, GroupVisibility, ListingStatus, MediaStatus } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { getAuthenticatedUser } from "../auth";
import { prisma } from "../db";
import { HttpError } from "../errors";
import { assertCanViewPost } from "../posts.access";
import { distanceInKm } from "../geo";

export const hubRouter = Router();

hubRouter.get("/groups", async (request, response) => {
  const query = z.object({ q: z.string().trim().max(100).optional() }).parse(request.query);
  const groups = await prisma.group.findMany({
    where: {
      visibility: GroupVisibility.PUBLIC,
      ...(query.q ? { name: { contains: query.q, mode: "insensitive" } } : {})
    },
    take: 30,
    orderBy: { createdAt: "desc" },
    include: { _count: { select: { members: true, posts: true } } }
  });
  response.json({ items: groups });
});

hubRouter.post("/groups", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const input = z.object({
    name: z.string().trim().min(3).max(120),
    slug: z.string().trim().toLowerCase().min(3).max(140).regex(/^[a-z0-9-]+$/),
    description: z.string().max(2000).optional(),
    visibility: z.nativeEnum(GroupVisibility).default(GroupVisibility.PUBLIC),
    mode: z.nativeEnum(GroupMode).default(GroupMode.DISCUSSION)
  }).parse(request.body);
  const group = await prisma.group.create({
    data: {
      ...input,
      ownerId: user.id,
      description: input.description ?? null,
      members: { create: { userId: user.id, role: "OWNER" } }
    }
  });
  response.status(201).json({ group });
});

hubRouter.post("/groups/:groupId/join", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { groupId } = z.object({ groupId: z.string() }).parse(request.params);
  const group = await prisma.group.findUnique({ where: { id: groupId }, select: { id: true, visibility: true } });
  if (!group || group.visibility === GroupVisibility.PRIVATE) throw new HttpError(404, "Public group not found");
  const member = await prisma.groupMember.upsert({
    where: { groupId_userId: { groupId, userId: user.id } },
    create: { groupId, userId: user.id },
    update: {}
  });
  response.status(201).json({ member: { groupId: member.groupId, role: member.role } });
});

hubRouter.get("/groups/:groupId/posts", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { groupId } = z.object({ groupId: z.string() }).parse(request.params);
  const group = await prisma.group.findUnique({ where: { id: groupId }, select: { id: true, visibility: true } });
  if (!group) throw new HttpError(404, "Group not found");
  const membership = await prisma.groupMember.findUnique({
    where: { groupId_userId: { groupId, userId: user.id } },
    select: { userId: true }
  });
  if (group.visibility === GroupVisibility.PRIVATE && !membership) throw new HttpError(403, "Join this private group to view posts");
  const posts = await prisma.post.findMany({
    where: { groupId, deletedAt: null, publishedAt: { not: null } },
    orderBy: { publishedAt: "desc" },
    take: 30,
    include: {
      author: { select: { id: true, username: true, displayName: true, isVerified: true } },
      media: { orderBy: { position: "asc" }, include: { mediaAsset: true } }
    }
  });
  const visiblePosts = await Promise.all(posts.map(async (post) => {
    try {
      await assertCanViewPost(post.id, user.id);
      return post;
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    }
  }));
  response.json({ items: visiblePosts.filter((post) => post !== null) });
});

hubRouter.get("/listings", async (request, response) => {
  const query = z.object({
    category: z.string().max(80).optional(),
    maxPrice: z.coerce.number().positive().optional(),
    lat: z.coerce.number().min(-90).max(90).optional(),
    lng: z.coerce.number().min(-180).max(180).optional(),
    distanceKm: z.coerce.number().positive().max(500).default(50)
  }).refine((value) => (value.lat === undefined) === (value.lng === undefined), "Latitude and longitude must be supplied together").parse(request.query);
  const listings = await prisma.listing.findMany({
    where: {
      status: ListingStatus.ACTIVE,
      ...(query.category ? { category: query.category } : {}),
      ...(query.maxPrice ? { price: { lte: query.maxPrice } } : {}),
      ...(query.lat !== undefined && query.lng !== undefined ? {
        locationLat: { gte: query.lat - query.distanceKm / 111, lte: query.lat + query.distanceKm / 111 },
        locationLng: { gte: query.lng - query.distanceKm / (111 * Math.max(Math.cos(query.lat * Math.PI / 180), 0.1)), lte: query.lng + query.distanceKm / (111 * Math.max(Math.cos(query.lat * Math.PI / 180), 0.1)) }
      } : {})
    },
    orderBy: { createdAt: "desc" },
    take: 40,
    include: {
      seller: { select: { id: true, username: true, displayName: true, isVerified: true } },
      media: { orderBy: { position: "asc" }, include: { mediaAsset: true } }
    }
  });
  const center = query.lat === undefined || query.lng === undefined
    ? null
    : { lat: query.lat, lng: query.lng };
  const items = center === null
    ? listings
    : listings.flatMap((listing) => {
      if (listing.locationLat === null || listing.locationLng === null) return [];
      const distanceKm = distanceInKm(center.lat, center.lng, listing.locationLat, listing.locationLng);
      return distanceKm <= query.distanceKm ? [{ ...listing, distanceKm }] : [];
    }).sort((a, b) => a.distanceKm - b.distanceKm);
  response.json({ items });
});

hubRouter.post("/listings", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const input = z.object({
    title: z.string().trim().min(3).max(160),
    description: z.string().trim().min(1).max(5000),
    category: z.string().trim().min(1).max(80),
    price: z.number().positive().max(1_000_000_000),
    currency: z.string().length(3).default("USD"),
    locationName: z.string().max(255).optional(),
    locationLat: z.number().min(-90).max(90).optional(),
    locationLng: z.number().min(-180).max(180).optional(),
    mediaAssetIds: z.array(z.string()).min(1).max(20)
  }).parse(request.body);
  const ownedMedia = await prisma.mediaAsset.findMany({
    where: { id: { in: input.mediaAssetIds }, uploaderId: user.id, status: MediaStatus.READY },
    select: { id: true }
  });
  if (ownedMedia.length !== input.mediaAssetIds.length) throw new HttpError(400, "One or more media assets are unavailable");
  const listing = await prisma.listing.create({
    data: {
      sellerId: user.id,
      title: input.title,
      description: input.description,
      category: input.category,
      price: input.price,
      currency: input.currency.toUpperCase(),
      status: ListingStatus.ACTIVE,
      locationName: input.locationName ?? null,
      locationLat: input.locationLat ?? null,
      locationLng: input.locationLng ?? null,
      media: { create: input.mediaAssetIds.map((mediaAssetId, position) => ({ mediaAssetId, position })) }
    }
  });
  response.status(201).json({ listing });
});

hubRouter.post("/listings/:listingId/message-seller", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { listingId } = z.object({ listingId: z.string() }).parse(request.params);
  const listing = await prisma.listing.findUnique({ where: { id: listingId }, select: { id: true, sellerId: true } });
  if (!listing || listing.sellerId === user.id) throw new HttpError(404, "Listing not found");
  const participantIds = [listing.sellerId, user.id];
  let conversation = await prisma.conversation.findFirst({
    where: {
      kind: "DIRECT",
      members: { some: { userId: user.id } },
      AND: [{ members: { some: { userId: listing.sellerId } } }]
    },
    include: { members: { select: { userId: true } } },
    orderBy: { updatedAt: "desc" }
  });
  if (conversation && (conversation.members.length !== 2 || !conversation.members.every(({ userId }) => participantIds.includes(userId)))) {
    conversation = null;
  }
  if (!conversation) {
    conversation = await prisma.conversation.create({
      data: {
        kind: "DIRECT",
        createdById: user.id,
        members: { create: participantIds.map((userId) => ({ userId })) }
      },
      include: { members: { select: { userId: true } } }
    });
  }
  await prisma.listingConversation.upsert({
    where: { listingId_conversationId: { listingId, conversationId: conversation.id } },
    create: { listingId, conversationId: conversation.id },
    update: {}
  });
  response.status(201).json({ conversationId: conversation.id });
});

hubRouter.get("/listings/saved", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const saved = await prisma.savedListing.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: "desc" },
    take: 100,
    include: { listing: { include: { media: { orderBy: { position: "asc" }, include: { mediaAsset: true } } } } }
  });
  response.json({ items: saved.map(({ listing }) => listing) });
});

hubRouter.put("/listings/:listingId/save", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { listingId } = z.object({ listingId: z.string() }).parse(request.params);
  const listing = await prisma.listing.findFirst({ where: { id: listingId, status: ListingStatus.ACTIVE }, select: { id: true } });
  if (!listing) throw new HttpError(404, "Listing not found");
  await prisma.savedListing.upsert({
    where: { listingId_userId: { listingId, userId: user.id } },
    create: { listingId, userId: user.id },
    update: {}
  });
  response.status(204).end();
});

hubRouter.delete("/listings/:listingId/save", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { listingId } = z.object({ listingId: z.string() }).parse(request.params);
  await prisma.savedListing.deleteMany({ where: { listingId, userId: user.id } });
  response.status(204).end();
});

hubRouter.get("/events", async (request, response) => {
  const query = z.object({
    from: z.coerce.date().optional(),
    lat: z.coerce.number().min(-90).max(90).optional(),
    lng: z.coerce.number().min(-180).max(180).optional(),
    distanceKm: z.coerce.number().positive().max(500).default(100)
  }).parse(request.query);
  const events = await prisma.event.findMany({
    where: {
      startsAt: { gte: query.from ?? new Date() },
      ...(query.lat !== undefined ? { locationLat: { gte: query.lat - query.distanceKm / 111, lte: query.lat + query.distanceKm / 111 } } : {}),
      ...(query.lng !== undefined ? { locationLng: { gte: query.lng - query.distanceKm / 111, lte: query.lng + query.distanceKm / 111 } } : {})
    },
    orderBy: { startsAt: "asc" },
    take: 40,
    include: {
      host: { select: { id: true, username: true, displayName: true } },
      _count: { select: { rsvps: true } }
    }
  });
  const center = query.lat === undefined || query.lng === undefined
    ? null
    : { lat: query.lat, lng: query.lng };
  const items = center === null
    ? events
    : events.flatMap((event) => {
      if (event.locationLat === null || event.locationLng === null) return [];
      const distanceKm = distanceInKm(center.lat, center.lng, event.locationLat, event.locationLng);
      return distanceKm <= query.distanceKm ? [{ ...event, distanceKm }] : [];
    }).sort((a, b) => a.distanceKm - b.distanceKm);
  response.json({ items });
});

hubRouter.post("/events", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const input = z.object({
    title: z.string().trim().min(1).max(200),
    description: z.string().max(5000).optional(),
    coverMediaId: z.string().optional(),
    startsAt: z.coerce.date(),
    endsAt: z.coerce.date().optional(),
    locationName: z.string().max(255).optional(),
    locationLat: z.number().min(-90).max(90).optional(),
    locationLng: z.number().min(-180).max(180).optional(),
    onlineUrl: z.string().url().max(2048).optional()
  }).superRefine((event, context) => {
    if (event.endsAt && event.endsAt <= event.startsAt) {
      context.addIssue({ code: "custom", path: ["endsAt"], message: "Event end must be after its start" });
    }
    if ((event.locationLat === undefined) !== (event.locationLng === undefined)) {
      context.addIssue({ code: "custom", path: ["locationLat"], message: "Location coordinates must be supplied together" });
    }
  }).parse(request.body);
  if (input.coverMediaId) {
    const cover = await prisma.mediaAsset.findFirst({
      where: { id: input.coverMediaId, uploaderId: user.id, status: MediaStatus.READY },
      select: { id: true }
    });
    if (!cover) throw new HttpError(400, "Event cover is unavailable");
  }
  const event = await prisma.event.create({
    data: {
      hostId: user.id,
      title: input.title,
      description: input.description ?? null,
      coverMediaId: input.coverMediaId ?? null,
      startsAt: input.startsAt,
      endsAt: input.endsAt ?? null,
      locationName: input.locationName ?? null,
      locationLat: input.locationLat ?? null,
      locationLng: input.locationLng ?? null,
      onlineUrl: input.onlineUrl ?? null
    }
  });
  response.status(201).json({ event });
});

hubRouter.post("/events/:eventId/rsvp", async (request, response) => {
  const user = getAuthenticatedUser(request);
  const { eventId } = z.object({ eventId: z.string() }).parse(request.params);
  const { status } = z.object({ status: z.nativeEnum(EventRsvpStatus) }).parse(request.body);
  if (!(await prisma.event.findUnique({ where: { id: eventId }, select: { id: true } }))) {
    throw new HttpError(404, "Event not found");
  }
  const rsvp = await prisma.eventRsvp.upsert({
    where: { eventId_userId: { eventId, userId: user.id } },
    create: { eventId, userId: user.id, status },
    update: { status }
  });
  response.json({ rsvp });
});
