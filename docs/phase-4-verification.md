# Vyzu — Phase 4: Verification

## Prerequisites

Use Node.js 20+ and npm. Start PostgreSQL and Redis with Docker Compose:

```bash
cp .env.example .env
docker compose up -d
npm install
```

If Docker is unavailable on macOS, install and start local services instead:

```bash
brew install postgresql@16 redis
brew services start postgresql@16
brew services start redis
```

Configure a PostgreSQL role and database matching `DATABASE_URL` in the root `.env`. For photo uploads and media processing, also start MinIO with Docker Compose; install FFmpeg on the media-worker host.

## Verify the backend and database

Run these commands from the repository root. Seed only after the migration succeeds:

```bash
npm run db:validate
npm run db:generate
npm run db:migrate
npm run db:seed
npm run typecheck
npm test
npm run build
```

The API loads the root `.env` when started from the root workspace command:

```bash
npm run dev
curl --fail http://localhost:4100/v1/health
```

If port 4000 is already in use, run `PORT=4101 npm run dev` and check `http://localhost:4101/v1/health`.

## Verify the mobile client

```bash
npm run frontend:typecheck
npm run frontend:export:web
cd frontend
npx expo export --platform ios
```

For a browser preview, run `npm run frontend:web` from the repository root. Android launch/export additionally requires the Android SDK and `adb` to be installed and configured.
