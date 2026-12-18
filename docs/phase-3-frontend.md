# Vyzu — Phase 3: Mobile and Web Client

## Run the client

From the repository root:

```bash
npm install
npm run frontend:web
```

Expo prints the local web URL in the terminal. Use `npm run frontend:start` for the Expo device/simulator menu, or `npm run frontend:ios` / `npm run frontend:android` when the corresponding simulator or device tooling is installed.

The client has a read-only sample preview, so it can be explored without a running API. Sign-in, feed refresh, comments, and messaging require the Phase 2 API, PostgreSQL, and Redis. Photo publishing additionally requires configured object storage. Start the API with `npm run dev`; it listens on port `4100` by default, matching the mobile client's default `http://localhost:4100/v1`. Set `EXPO_PUBLIC_API_URL` in `frontend/.env` to the API's `/v1` URL when the client and API are not reachable at the same `localhost` address (for example, a physical phone needs the development computer's LAN address).

Firebase Email/Password sign-in uses the Vyzu Firebase project and persists native auth with AsyncStorage. New accounts receive a verification email; the app checks `emailVerified` before granting access and still obtains the existing Vyzu API session for social features. Existing API accounts are linked to Firebase the first time they sign in and must verify their email before continuing. Firebase Web API configuration is public client configuration; restrict its API key in Google Cloud Console.

Firebase Phone Auth and Firestore-backed chat are not enabled in the client yet. Phone Auth requires a reCAPTCHA verifier, and real SMS delivery can incur charges; do not treat Firebase Console test numbers as real SMS delivery. The current inbox continues using the API's authorized Socket.IO messaging. Do not use Firestore Test Mode for real users: secure Firestore chat needs server-authorized conversation membership before client reads/writes are enabled.

## Verify the client

```bash
npm run frontend:typecheck
npm run frontend:export:web
```

The provided `assets/vyzu-logo.png` is used directly as the configured app icon, web favicon, native splash asset, and in the in-app splash and login branding.

## Current scope

The app shell includes five destinations, Firebase-backed Email/Password verification with Vyzu API sessions, secure native token storage, feed rendering and refresh, reaction/comment actions, photo/text post creation, inbox notes and messaging, profile preview, Hub, and a gesture-driven Reels preview. Inbox supports local conversation search, account discovery, direct and group chat creation, 24-hour vanish-mode selection, realtime text messages, typing state, read receipts, and message reactions. Captions support account @mentions with account suggestions, persisted post tags, and mention notifications; tag suggestions exclude blocked accounts and private accounts the viewer does not follow. Home search filters the posts currently loaded in the client by caption and creator; Hub search filters the groups, listings, and events currently displayed. These are client-side searches, not a server-wide search index. Image uploads use the signed S3-compatible media API. Reels includes authenticated live-room discovery and creation, persisted chat history, realtime Socket.IO chat, typing state, viewer counts, and emoji reactions. The live-room UI does not transmit camera video: a streaming ingest/relay provider and native broadcast integration are still required. Phone OTP, social-provider sign-in, Firestore-backed chat, story publishing/viewing, advanced video editing, and production creator analytics still need their provider/backend integrations.
