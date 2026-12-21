# Hub listing metadata (Zapstore / NIP-82-inspired)

Vyzu's `Hub` marketplace currently stores human listings with the fields on
`model Listing` in `backend/prisma/schema.prisma` (`title`, `description`,
`category`, `price`, `currency`, `locationName`, `status`, `sellerId`, …).

To make Hub a first-class home for apps, tools, creators and community
software — without breaking existing listings or requiring a migration right
away — we document an optional set of listing metadata inspired by
[Zapstore](https://zapstore.dev) and Nostr NIP-82 (app registry events).
These fields are **optional and additive**: existing rows stay valid with them
absent, and the current `GET /v1/hub/listings` endpoint ignores unknown fields.

## Optional metadata fields

| Field            | Type              | Notes |
| ---------------- | ----------------- | ----- |
| `appId`          | `String?`         | Stable, reverse-DNS or platform-style identifier for software listings, e.g. `dev.vyzu.app` or `org.framasoft.peertube`. Unique per listing when present. |
| `version`        | `String?`         | Human-readable release string, e.g. `2.4.0` or `2026.12.1`. Free-form; no SemVer enforcement at the DB layer. |
| `publisherName`  | `String?`         | Display name of the publisher/developer when it differs from the seller's `@username` / display name. |
| `verifiedBadge`  | `Boolean` default `false` | Set only by server-side moderation/admin verification of the publisher or package signing key. Never trusted from client input. |
| `license`        | `String?`         | SPDX identifier or short license label, e.g. `MIT`, `AGPL-3.0-or-later`, `CC-BY-SA-4.0`, `Proprietary`. |
| `downloadUrl`    | `String?` (HTTPS) | Canonical download / install page for software listings. Must be `https:`, no embedded credentials, max 2048 chars — mirror the sanitization used for `User.website`. |

Optional metadata would live either as six nullable columns on `Listing` or as
a validated JSON column (`listingMetadata Json?`) if new fields are expected
to appear frequently. The public API should expose them as an optional
`metadata` object so the current mobile client keeps working unchanged.

## Example listing payload (future API shape)

```json
{
  "id": "lst_01J...",
  "title": "PeerTube",
  "description": "Self-hosted, federated video hosting.",
  "category": "SOFTWARE",
  "price": 0,
  "currency": "USD",
  "locationName": null,
  "status": "ACTIVE",
  "seller": { "id": "usr_...", "username": "framasoft", "displayName": "Framasoft", "isVerified": true },
  "metadata": {
    "appId": "org.framasoft.peertube",
    "version": "7.1.0",
    "publisherName": "Framasoft",
    "verifiedBadge": true,
    "license": "AGPL-3.0-or-later",
    "downloadUrl": "https://joinpeertube.org/install"
  }
}
```

## Rules for future implementation

1. **Validation** — `appId` matches `^[a-z0-9]+([._-][a-z0-9]+)+$` (lowercase),
   `version` is trimmed to ≤ 40 chars, `publisherName` ≤ 80 chars, `license`
   ≤ 64 chars, `downloadUrl` must be HTTPS with no userinfo and ≤ 2048 chars.
2. **Verified badge** — server-controlled only. A seller can never set
   `verifiedBadge: true` through create/update listing endpoints; it is granted
   by the same moderation path that sets `User.isVerified`.
3. **No new trust requirement for buyers** — metadata is informational.
   Vyzu does not host or proxy the `downloadUrl`; tapping it opens the system
   browser with the same safe-link handling as `watchUrl` in PeerTube cards.
4. **Backfill** — existing listings simply have no `metadata`; the UI hides the
   software block unless `appId` or `downloadUrl` is present.
5. **Uniqueness** — when `appId` is added, a partial unique index on
   `(appId)` where `appId IS NOT NULL AND deletedAt IS NULL` keeps duplicate
   software listings out of the marketplace.
