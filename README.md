# Vyzu

Vyzu is a private social platform built as an npm-workspaces monorepo:

- **`backend/`** — Express 5 REST API, Socket.IO realtime gateway, Prisma/PostgreSQL persistence, Redis caching & queues, S3-compatible media pipeline, and the Rocket.Chat + Signal Inbox connectors.
- **`frontend/`** — Expo (React Native + Expo Web) client with Feed, Reels, Create, Hub, Live, and Inbox screens.

> **Private & proprietary.** This repository is not open source. All rights reserved; see [`LICENSE`](./LICENSE). Never commit real credentials — `.env` files are ignored by git.

## Repository structure

```text
vyzu/
├── backend/                       # API + Prisma (workspace: @vyzu/backend)
│   ├── prisma/
│   │   ├── schema.prisma          # Database schema
│   │   ├── migrations/            # Prisma migrations
│   │   └── seed.ts                # Demo data seed
│   ├── src/
│   │   ├── routes/                # REST route modules
│   │   ├── scripts/               # verify-inbox CLI
│   │   ├── workers/               # Media queue & worker
│   │   ├── rocketchat.service.ts  # Rocket.Chat connector
│   │   ├── signal.service.ts      # Signal (signal-cli-rest-api) connector
│   │   └── ...
│   └── test/                      # node:test unit tests
├── frontend/                      # Expo client (workspace: @vyzu/frontend)
│   ├── app/                       # Expo Router routes
│   ├── src/
│   │   ├── components/            # Shared UI primitives
│   │   ├── features/              # Feed, Reels, Create, Hub, Inbox, Live
│   │   ├── motion/                # Shared animation system
│   │   ├── services/              # API, socket, media, Firebase clients
│   │   └── theme/
│   └── assets/                    # App icons & splash assets
├── assets/                        # Canonical brand assets
├── docs/                          # Blueprint, phase notes & Inbox setup guide
├── docker-compose.yml             # Local PostgreSQL, Redis, MinIO
├── prisma.config.ts               # Prisma CLI configuration
├── .env.example                   # Environment template (no secrets)
└── package.json                   # Root scripts & workspaces
```

## Prerequisites

- Node.js 20+ and npm
- PostgreSQL 16, Redis 7, and MinIO (S3-compatible storage) — `docker-compose.yml` is provided
- FFmpeg on the media-worker host for video processing

## Getting started

```bash
cp .env.example .env          # then fill in real values; .env is git-ignored
docker compose up -d          # PostgreSQL, Redis, MinIO (skip if you run them locally)
npm install
npm run db:generate
npm run db:migrate            # or: npm run db:deploy
npm run db:seed               # optional demo data
npm run dev                   # API at http://localhost:4100/v1
```

In a second terminal, start the client:

```bash
npm run frontend:web          # Expo Web at http://localhost:8081
# or: npm run frontend:start / frontend:ios / frontend:android
```

For a physical device, set `EXPO_PUBLIC_API_URL` in `frontend/.env` to your computer's LAN address ending in `/v1`.

## Root scripts

| Script | Description |
| --- | --- |
| `npm run dev` | Start the backend API in watch mode |
| `npm run build` / `npm start` | Compile and run the backend |
| `npm run typecheck` | Type-check the backend |
| `npm test` | Run backend + local vault unit tests |
| `npm run worker:media` | Run the media processing worker |
| `npm run db:validate` / `db:generate` / `db:migrate` / `db:deploy` / `db:seed` | Prisma database tasks |
| `npm run inbox:verify` | Verify Rocket.Chat and Signal Inbox connections |
| `npm run frontend:web` / `frontend:start` / `frontend:ios` / `frontend:android` | Run the Expo client |
| `npm run frontend:typecheck` | Type-check the frontend |
| `npm run frontend:test` | Run frontend local vault/backup unit tests |
| `npm run frontend:export:web` | Build the static web export |

## Features

- **Inbox integrations** — Rocket.Chat and Signal (via `signal-cli-rest-api`) sync into the Inbox simultaneously, with connection status, verification, manual sync, and Rocket.Chat personal-access-token generation from the app. See [`docs/INBOX_SETUP.md`](./docs/INBOX_SETUP.md).
- **Guest Reels preview** — people can watch Reels without an account, capped at **20 distinct reels** per guest (enforced server-side in Redis, 30-day TTL). Rewatching does not consume quota; the 21st distinct reel requires sign-in.
- **Social core** — Firebase email/password sign-in with Vyzu API sessions, feed, posts, reactions, comments, stories, live rooms with realtime chat, Hub (groups, listings, events), and profile.
- **PeerTube source with age verification** — a free, safe external video source appears in Reels/Home with `@channel · via PeerTube` attribution, dark caption scrim, and local + backend Report. All PeerTube content is filtered server-side for every user (never `nsfw`, never non-zero `nsfwFlags`, blocked sexual/adult keywords rejected globally); under-13 accounts are blocked and unverified accounts default to strict safe mode. `POST /v1/profile/verify-age` stores only a server-computed age group (coarse birth year, no IDs/DOB logging), with cooldown/rate limits against tier-bypass loops. Configure optional curated instances with `PEERTUBE_INSTANCES` and extra blocked terms with `PEERTUBE_BLOCKED_KEYWORDS`.
- **Local-first encrypted vault & backups** — Web caches messages, drafts, Saved Vault notes, preferences, and the `@username` profile snapshot in an IndexedDB local vault encrypted with AES-GCM-256; Native wires the same adapter to `expo-secure-store` (and swaps cleanly to `expo-file-system` `documentDirectory`). If the free-tier API is waking or unreachable, cached data loads with an “Offline / Waking server…” badge. Settings → Comfort & Privacy Lab exports a passphrase-protected `.vyzu` backup (PBKDF2-SHA256 → AES-GCM) and restores it on a fresh device/database. Sign-in and identity remain server-validated; backups never grant account access and passphrases/decrypted content are never logged.

## Deploying to Render

The deployed service uses the repository root with:

- **Build command:** `npm install --include=dev && npm run build && npm run db:deploy` — installs build-time dev dependencies (TypeScript, `@types/*`), generates the Prisma client, compiles the backend, and applies pending migrations.
- **Start command:** `npm run start`
- **Health check path:** `/v1/health`
- **Environment variables:** `NODE_ENV=production`, `DATABASE_URL` (PostgreSQL), `REDIS_URL` (Render Key Value / Redis), `JWT_ACCESS_SECRET`, `OTP_HASH_SECRET`, and `WEB_ORIGIN` (the public client origin). `S3_*`, SMTP, and Inbox integration variables are optional; without S3, media uploads are unavailable.

`NODE_ENV=production` makes `npm install` skip devDependencies, so always pass `--include=dev` in the build command or `tsc` and the `@types/*` packages will be missing.

## Environment & security

- Copy `.env.example` to `.env` at the repository root. The backend loads it from there; a Rocket.Chat token generated from the Inbox UI is persisted back to `.env` with `0600` permissions.
- `.env`, build output, logs, and `node_modules` are ignored by git. Only `.env.example` (with placeholders) is committed.
- Firebase Web API configuration in `frontend/src/services/firebase.ts` is public client configuration; restrict its API key in Google Cloud Console.
- This is a **private** repository. Do not make it public or redistribute without authorization.

## Documentation

- [`docs/INBOX_SETUP.md`](./docs/INBOX_SETUP.md) — Rocket.Chat + Signal Inbox setup and troubleshooting
- [`docs/phase-1-blueprint.md`](./docs/phase-1-blueprint.md) — architecture blueprint
- [`docs/phase-2-backend.md`](./docs/phase-2-backend.md) — backend implementation
- [`docs/phase-3-frontend.md`](./docs/phase-3-frontend.md) — mobile/web client
- [`docs/phase-4-verification.md`](./docs/phase-4-verification.md) — verification steps
