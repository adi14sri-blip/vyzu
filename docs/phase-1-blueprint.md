# Vyzu — Phase 1: Blueprint & Schema

Vyzu is designed as a dark-first, cross-platform social product. Phase 1 establishes the service boundaries, data model, and monorepo layout before implementation. The official supplied logo is preserved at [`assets/vyzu-logo.png`](../assets/vyzu-logo.png); clients should reference this same source asset for the app icon, splash, onboarding, and home header.

## Architecture

```mermaid
flowchart TB
  subgraph clients["Clients"]
    IOS["iOS / Android<br/>Expo + React Native"]
    WEB["Responsive Web<br/>Expo Web"]
  end
  subgraph edge["Edge & delivery"]
    CDN["CDN<br/>images, HLS segments"]
    WAF["TLS / WAF / rate limits"]
  end
  subgraph app["Vyzu API — NestJS modular monolith"]
    REST["REST API<br/>versioned /v1"]
    WS["Socket.IO gateway<br/>chat, presence, live"]
    AUTH["Auth & identity"]
    SOCIAL["Social graph, posts,<br/>stories, comments"]
    HUB["Groups, marketplace,<br/>events"]
    MEDIA["Media orchestration"]
    FEED["Feed & discovery ranking"]
    CREATOR["Creator, channels,<br/>analytics"]
  end
  subgraph data["Data & infrastructure"]
    PG[("PostgreSQL<br/>Prisma source of truth")]
    REDIS[("Redis<br/>cache, queues, presence,<br/>rate limits")]
    OBJ[("S3-compatible storage<br/>MinIO local / S3 prod")]
    WORKER["Background workers<br/>transcode, thumbnails,<br/>notifications, cleanup"]
    SEARCH[("Search index<br/>phase 2 adapter")]
  end
  IOS --> WAF
  WEB --> WAF
  WAF --> REST
  WAF --> WS
  REST --> AUTH
  REST --> SOCIAL
  REST --> HUB
  REST --> MEDIA
  REST --> FEED
  REST --> CREATOR
  WS --> REDIS
  AUTH --> PG
  SOCIAL --> PG
  HUB --> PG
  CREATOR --> PG
  FEED --> PG
  REST <--> REDIS
  MEDIA --> OBJ
  MEDIA --> PG
  WORKER --> REDIS
  WORKER --> PG
  WORKER --> OBJ
  SOCIAL --> SEARCH
  CDN --> OBJ
  IOS --> CDN
  WEB --> CDN
```

### Runtime and scale boundaries

- **Clients:** Expo + React Native + TypeScript with Expo Router, Reanimated, Gesture Handler, and `expo-av`/a maintained native HLS player adapter. Expo Web shares product logic and responsive screens; platform-specific media and permission adapters stay isolated.
- **API:** NestJS modular monolith initially, divided into auth, users, social, feed, media, messaging, hub, live, creator, and moderation modules. REST is the public client contract; Socket.IO handles ephemeral presence and low-latency events. This avoids premature microservices while allowing modules to be extracted behind stable contracts.
- **Persistence:** PostgreSQL is authoritative. Prisma migrations own relational schema changes. Feed ranking is computed from followed-user, interest, freshness, and interaction signals; Redis caches short-lived feed pages and counters but never becomes the source of truth.
- **Realtime and jobs:** Redis-backed queues/workers process media transcoding, HLS packaging, thumbnail generation, push notifications, analytics aggregation, and expiry cleanup. Socket.IO events are authorized against persisted conversation/group membership.
- **Media:** Clients request short-lived signed upload URLs; media metadata and ownership are stored in PostgreSQL, bytes and renditions in S3-compatible storage. Local development uses MinIO. HLS playback is CDN-delivered; private media uses signed, expiring access.
- **Reliability/security:** JWT access tokens are short-lived with rotating, revocable refresh sessions; OTPs and provider credentials are stored as hashes/references, never plaintext. Apply per-user and per-IP rate limits, idempotency keys to write endpoints, audit/moderation workflows, encryption in transit/at rest, and least-privilege storage policies.
- **Scale path:** Stateless API replicas behind a load balancer; PostgreSQL connection pooling and read replicas when needed; Redis clustered when required; queue workers scaled independently; high-volume append-only tables (messages, notifications, views, analytics) can be time-partitioned in a later migration without changing API contracts.

### Design and product decisions

- Dark-first visual tokens use obsidian `#09090B`, electric violet `#7C3AED`, and cyan `#06B6D4`; a light theme is a client preference.
- Motion is centralized in a shared MotionSystem, with Reanimated worklets for gesture-bound UI and reduced-motion/accessibility support. Video decode/network work remains separate from UI animation.
- The schema keeps shared post/story/listing/comment/message media in a common media asset registry, while explicit join models preserve ordering and ownership.
- Duets and Stitches are explicitly connected to their source Reel; group chat and marketplace listing conversations are persisted links, with authorization and participant synchronization enforced by the API.
- Stories and Instants have `expiresAt`; cleanup is asynchronous. Expiry checks must also be enforced at read time so delayed cleanup cannot expose expired content.
- Limits and time windows that need transactional enforcement (20 carousel items, three pinned posts, 15-minute comment edits, sticker/poll choices, and 5-second Stitch clips) are service-level invariants; enforce them in validated commands and tests rather than trusting client-supplied values.
- The schema supports the requested product surfaces; integrations such as Google/Apple auth, HLS transcoding, push delivery, payments/gifts, search, and recommendation models are adapters/services, not hardwired vendor dependencies.

## Project structure

```text
vyzu/
├── backend/                         # Express REST + Socket.IO API with Prisma
│   ├── prisma/
│   │   ├── schema.prisma            # relational source schema
│   │   ├── migrations/
│   │   └── seed.ts
│   ├── src/
│   │   ├── routes/                  # auth, users, posts, feed, reels, media, inbox, hub, live ...
│   │   ├── scripts/                 # verify-inbox CLI
│   │   ├── workers/                 # media queue and worker
│   │   ├── *.ts                     # auth, config, db, redis, realtime, feed/reels/inbox services
│   │   └── ...
│   ├── test/                        # node:test unit tests
│   └── package.json                 # @vyzu/backend
├── frontend/                        # Expo React Native + Expo Web client
│   ├── app/                         # Expo Router routes
│   ├── src/
│   │   ├── components/
│   │   ├── features/                # feed, reels, create, hub, inbox
│   │   ├── motion/                  # MotionSystem and shared transitions
│   │   ├── services/                # API, socket, media, Firebase clients
│   │   └── theme/
│   ├── assets/
│   │   └── vyzu-logo.png            # exact supplied logo; copied for bundling
│   └── package.json                 # @vyzu/frontend
├── assets/
│   └── vyzu-logo.png                # canonical provided brand asset
├── docs/                            # setup, blueprint, and phase notes
├── docker-compose.yml               # local PostgreSQL, Redis, MinIO
├── prisma.config.ts                 # Prisma CLI config (schema lives in backend/prisma)
├── package.json                     # npm workspaces + root scripts
├── .env.example                     # documented environment template (no secrets)
└── README.md
```

The root `assets/vyzu-logo.png` is the canonical checked-in source. The mobile app can reference it directly using a workspace-relative asset import, or bundle a byte-identical copy under `frontend/assets/` if the chosen Expo asset pipeline requires app-local assets. Do not redraw, replace, or apply destructive edits to the logo.

## Phase 1 acceptance and next phases

- The architecture and proposed module boundaries are documented above.
- `backend/prisma/schema.prisma` defines the relational entities, relations, constraints, and indexes for authentication, social graph, posts/reactions/comments, stories/Instants, media, messaging, groups, marketplace, events, live rooms, notifications, and creator analytics.
- The official logo is present at `assets/vyzu-logo.png`.
- Phase 2 implementation and local setup are described in [`phase-2-backend.md`](./phase-2-backend.md); Phase 3 should build the five-tab Expo client; Phase 4 should run Prisma validation/migrations, seed, type checks, and builds.

This is the Phase 1 foundation, not a claim that the API or UI has already been implemented. Production launch still requires concrete deployment choices, abuse/safety policies, privacy and retention review, observability, load testing, and platform-specific media validation.
