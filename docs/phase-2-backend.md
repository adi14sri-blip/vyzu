# Vyzu — Phase 2: Backend & Realtime

## Local setup

Prerequisites: Node.js 20+, npm, Docker Compose, and FFmpeg on the host for HLS video processing.
For the full Phase 4 validation checklist, see [`phase-4-verification.md`](./phase-4-verification.md).

```bash
cp .env.example .env
docker compose up -d
npm install
npm run db:generate
npm run db:migrate
npm run db:seed
npm run typecheck
npm test
npm run build
```

If Docker Desktop is not installed on macOS, Homebrew can provide the database and cache for local API development:

```bash
brew install postgresql redis
brew services start postgresql
brew services start redis
createdb vyzu
```

Ensure `DATABASE_URL` in `.env` matches the local PostgreSQL role and database. Do not run `npm run db:seed` unless `npm run db:migrate` has completed successfully. Homebrew does not start the S3-compatible MinIO service; photo uploads require object storage, while API, text-post, inbox, and feed development need PostgreSQL and Redis.

Start the API and media worker in separate terminals:

```bash
npm run dev
npm run worker:media
```

API health check: `curl http://localhost:4100/v1/health`. MinIO console: `http://localhost:9001` (`minioadmin` / `minioadmin`). Change the local sample credentials and `JWT_ACCESS_SECRET` before exposing any service outside a developer machine. For production, use managed secrets, TLS, durable PostgreSQL/Redis, a private bucket, a CDN, and a production object-store adapter configuration.

To try the seeded account:

```bash
curl -X POST http://localhost:4100/v1/auth/signin \
  -H 'content-type: application/json' \
  -d '{"email":"maya@vyzu.local","password":"VyzuDemo!2026"}'
```

For production/release environments, apply checked-in migrations without creating new ones using `npm run db:deploy`.

The seed inserts three fictional accounts, relationships, topic preferences, posts, a forum group, a text-only example marketplace listing, an event/RSVP, a group DM, and a 24-hour note. It does not create media rows pretending that storage objects exist.

## Implemented API surface

- **Auth:** `POST /v1/auth/signup`, `POST /v1/auth/signin`, `POST /v1/auth/refresh`, `POST /v1/auth/logout`, `GET /v1/auth/me`. Access tokens are short-lived JWTs; refresh tokens are random opaque secrets stored only as SHA-256 hashes and rotated transactionally. Passwords use bcrypt.
- **Feed/social:** `GET /v1/feed`; `POST /v1/posts`; post reactions; nested comments and the server-enforced 15-minute edit window; `GET /v1/users/:username`, profile posts, follow/unfollow, private-follow-request approval, and block/unblock. Feed ordering uses freshness, engagement, and followed-creator signals. Private accounts, close-friends visibility, groups, and blocks are checked on these paths.
- **Media:** `POST /v1/media/uploads` creates a pending asset and returns a five-minute signed S3/MinIO PUT URL; `POST /v1/media/:assetId/complete` verifies stored size/type. `GET /v1/media/:assetId/playback` authorizes attached content and returns a short-lived URL; video assets use signed HLS manifest/segment routes. Video uploads enter the BullMQ HLS worker and transition to READY or FAILED; install FFmpeg on the worker host. Never mark a media asset ready based only on a client completion claim.
- **Inbox/notifications:** conversation creation/listing, paginated message history, text sends, notes with 24-hour expiry, persisted notification listing/read state, and Socket.IO message/typing/read/notification events. Follow, reaction, and comment notifications are persisted transactionally and broadcast to the recipient's socket room. Vanish-mode messages receive a 24-hour expiry and are filtered on reads; schedule database cleanup for expired rows in production.
- **Email OTP:** `POST /v1/auth/otp/email/request` sends a six-digit, ten-minute sign-in code through configured SMTP; `POST /v1/auth/otp/email/verify` consumes it once and returns a normal access/refresh session. Redis enforces a 60-second per-address cooldown and five requests per address per day; verification allows at most five guesses. Configure `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, optional paired `SMTP_USER`/`SMTP_PASSWORD`, verified `OTP_FROM`, and a separate random `OTP_HASH_SECRET` in the server environment. Do not commit credentials. SMS is not implemented; add a verified SMS provider before advertising phone OTP.
- **Permanent Number (PN) sign-in:** `POST /v1/auth/pn/request-otp` (`{ "pn": "PN-23" | "pn-23" | "23" }`) and `POST /v1/auth/pn/verify-otp` (`{ "pn": "PN-23", "token": "123456" }`). A PN is a public identifier and never signs in alone: the server looks up the account, requires a verified email identity (Supabase or verified email-code), and sends a Supabase Email OTP (`create_user: false`). Request always returns the same generic 200 for any well-formed PN (anti-enumeration), with a 60-second per-PN cooldown and 5/hour cap plus per-IP limits. Verification calls Supabase `/auth/v1/verify` server-side, confirms the `SUPABASE` AuthIdentity, then issues a normal Vyzu session and profile. Any bad PN, wrong/expired code or missing account returns the uniform `401 {"error":"Invalid Permanent Number or verification code."}`; five failed attempts per PN lock verification for 15 minutes. OTP codes are never logged or stored in the database or local vault. Requires `SUPABASE_URL` and `SUPABASE_ANON_KEY`.
- **Feed hygiene:** `POST /v1/feed/posts/report` logs a moderation `Report` for a native Vyzu post. Mute author and Hide are device-local preferences on the client and are never sent to the server.
- **Hub:** public group discovery/create/join and group posts; marketplace browse/create/save and seller conversation handoff; event create/discovery and RSVP. Optional Zapstore/NIP-82-inspired listing metadata (`appId`, `version`, `publisherName`, `verifiedBadge`, `license`, `downloadUrl`) is documented in `docs/hub-listing-schema.md` for a future migration; existing listings remain valid without it.
- **Live:** authenticated live-room listing/create/start/end, persisted message history (`GET /v1/live/:roomId/messages`), room viewer presence, chat, and ephemeral emoji reactions over Socket.IO. Production streaming video requires a separate ingest/relay provider; Socket.IO is not a video transport.
- **Rate limits:** Redis-backed atomic per-IP API and auth limits. Socket.IO Redis adapter fans events across API replicas. Feed ranking is isolated as a deterministic, unit-tested service.

Socket.IO authenticates with `io({ auth: { token: "<access token>" } })`. Events currently implemented:

| Event | Direction | Payload |
|---|---|---|
| `conversation:join` / `conversation:leave` | client → server | `{ conversationId }` |
| `message:send` | client → server | `{ conversationId, body, kind?: "TEXT" }` |
| `message:new` | server → room | persisted message |
| `conversation:read` | client → server | `{ conversationId }` |
| `conversation:typing` | both | `{ conversationId, isTyping, userId? }` |
| `message:react` / `message:reaction` | both | `{ conversationId, messageId, emoji }` / persisted toggle event |
| `live:join` / `live:leave` | client → server | `{ roomId }` |
| `live:viewer-count` | server → room | `{ roomId, viewerCount }` |
| `live:chat` / `live:chat:new` | both | `{ roomId, body }` / persisted chat |
| `live:reaction` | both | `{ roomId, emoji, userId?, createdAt? }` |
| `live:typing` | both | `{ roomId, isTyping, userId? }` |
| `notification:new` | server → user | persisted notification |
| `notification:read` | client → server | `{ notificationId }` |

Email OTP requests and verification are JSON POSTs to `/v1/auth/otp/email/request` (`{ "email": "person@example.com" }`) and `/v1/auth/otp/email/verify` (`{ "email": "person@example.com", "code": "123456" }`). The request response is generic to avoid confirming whether an address has an account.

## Operational notes and remaining production work

This phase is a backend foundation, not a fully launched social network. OTP delivery and Google/Apple identity-provider verification, push notifications, moderation queues/enforcement, search indexing, analytics aggregation, paid gifts/coin accounting, captions, and live-stream ingest remain integration work. Implement those behind provider interfaces before public launch. Run Prisma cleanup jobs for expired stories, notes, and vanish messages; configure moderation/report review; add observability and load tests; and test real mobile clients against the CDN and media pipeline.

Video HLS output uses a single-bitrate HLS playlist today, not multi-bitrate adaptive packaging. A production transcode profile should generate and validate a master playlist and multiple renditions, then publish immutable CDN URLs. `metadata.hlsKey` records the generated playlist object key for the playback adapter.
