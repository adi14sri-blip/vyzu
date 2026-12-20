# Vyzu — Modular Sections Blueprint

**Status:** Proposed implementation plan  
**Scope:** Eight dedicated sections — Home, Reels, Circles, Forums, Events, Hub, Inbox, Settings  
**Companion shell work:** `frontend/app/index.tsx`, `frontend/src/features/ComingNextScreen.tsx`

This document turns Vyzu from one growing feed-plus-Hub surface into independent, deeply crafted sections. Each section owns its screen, routes, models, cache policy, safety checks, and scroll budget. The shell stays small: five core tabs plus a **More** overflow drawer.

---

## 1. Non-negotiables

1. **Zero NSFW or sexual content, everywhere, for every age tier.** Adult verification relaxes only non-sexual category allowlists for external video; it never unlocks sexual content. Moderation runs server-side before data is cached or returned, and again on every write.
2. **Original implementation only.** Reference products are used for public UX, protocol, and API patterns only. No AGPL/MPL source files, components, styles, migrations, or tests are copied. Vyzu keeps its own names, schemas, types, UI, and tests.
3. **Age tier is server-computed and privacy-minimal.** Clients never send `ageTier`; only the existing `POST /v1/profile/verify-age` flow sets it from a birth year.
4. **No dead-end controls.** A section is either live, or its screen clearly says **Coming next** and offers only working navigation. Placeholder buttons that pretend to act are not allowed.
5. **The shell does not grow a seventh primary tab.** Secondary sections become live inside **More** one at a time. Promoting a section to the main bar requires removing or merging another core tab first.
6. **Offline is a read-and-queue experience, not a second source of truth.** Cached content is shown with its age; writes queue with idempotency keys and reconcile against the server.

### Reference research: patterns only

| Reference | Public material reviewed | Patterns adapted (not copied) |
| --- | --- | --- |
| **Loops** | Public product/feature pages and docs | Following-first chronological feed, opt-in discovery, creator trust signals, visible moderation, short-video player discipline, guest preview quota |
| **Bluesky / AT Protocol** | Public protocol docs for labels, custom feeds, `app.bsky.*` data shapes | A generic feed-item envelope, source attribution, label-based filtering, curated human feeds, "why am I seeing this" metadata |
| **Lemmy / Frontpage** | Public API upgrade docs and endpoint shapes | Topic communities, link/text posts, one vote per user per target, score + time sorting, nested comment paths, community tags |
| **Smoke Signal** | Public product docs and release notes | Event cards with date/location first, explicit RSVP states, interested/going visibility tiers, shareable event pages |
| **Local-first encrypted rooms** | Public architecture notes on encrypted circles and invite handoff | Per-room key, invite-only membership, key wrapping per member, local encrypted cache, optimistic timeline with sync state |

No dependency on these projects is introduced. External data is normalized through Vyzu-owned adapters and DTOs.

---

## 2. Current state → target map

| Today | Target |
| --- | --- |
| Core tabs: `Home`, `Reels`, `Create`, `Hub`, `Inbox`; Settings is a modal sheet | Same five core tabs. **More** drawer holds `Circles`, `Forums`, `Events`, `Settings` |
| `HubScreen` tabs: For You, Groups, Marketplace, Events | Hub becomes **Apps & Agents**. Groups → Circles; Events → Events; Marketplace listings remain reachable as a clearly labelled legacy overflow and keep `/v1/hub/listings*` until product decides whether Marketplace becomes a ninth section |
| Home mixes native posts and external cards in one long scroll | Home calm feed with human-curated topics and an AI-slop filter toggle |
| Reels already has a dedicated screen, PeerTube player, guest quota, and auto-scroll off by default | Keep it dedicated; add trust badges, data-saver variant, and quota/status route |
| Groups use `/v1/hub/groups*`, public join exists | Circles uses `/v1/circles*`, invite-only, private by default, client-side room keys |
| Events use `/v1/hub/events*` with create/list/RSVP | Events uses `/v1/events*`; `/v1/hub/events*` remains a compatibility alias for one release |
| Settings is a sheet with theme, comfort, E2EE, backup | Settings becomes a dedicated section; the sheet can stay as a quick-open surface until the section route ships |
| Local vault stores profile, conversations, notes, drafts, preferences | Add section snapshots and a v2 `.vyzu` backup format with backward-compatible restore |

### Target navigation model

```
Desktop sidebar                         Mobile bottom bar
────────────────                        ──────────────────
Home                                    Home  Reels  Create  Hub  Inbox  More
Reels
Create                                  More opens a bottom-sheet drawer:
Hub                                     • Circles   Coming next
Inbox                                   • Forums    Coming next
More  ▾                                 • Events    Coming next
  Circles   Soon                        • Settings  Open
  Forums    Soon
  Events    Soon
  Settings
```

**Implemented now in the shell**

- Core tabs remain directly visible and respect `hiddenTabs.reels` / `hiddenTabs.hub`.
- Desktop **More** expands inline under the main sidebar items.
- Mobile **More** opens a keyboard-safe, bottom-inset-aware drawer; it closes when selecting a section, opening Settings, tapping the backdrop, or resizing to desktop.
- `Circles`, `Forums`, and `Events` render a polished `ComingNextScreen` using `MORE_SECTIONS` as the single source of metadata.
- `Settings` opens the existing Settings sheet without leaving the current section.

**When a section ships:** replace its `Coming next` screen with the real section component, change its `MORE_SECTIONS` status from `soon` to `live`, keep the Five Core tabs unchanged, and add a `?section=<id>` deep link in the same change set.

---

## 3. Shared architecture

### 3.1 Frontend shape

```
frontend/
  app/
    index.tsx                 # shell, core tabs, More drawer, modal hosts
    _layout.tsx               # providers + global Safari scroll CSS
    e/[token].tsx             # later: public event invite landing route
  src/
    sections/
      registry.ts             # section id → component, title, icon, status, cache policy
      home/                   # HomeScreen + cards + topic rail + slop filter UI
      reels/                  # ReelsScreen, ReelPlayer, PeerTubePlayer, comments
      circles/                # list, room, invite, key handoff, voice notes
      forums/                 # communities, feed, thread, composer, nested comments
      events/                 # discover, detail, create/edit, RSVP, reminders, invite
      hub/                    # apps, agents, detail, install/consent, developer studio
      inbox/                  # conversations, messages, notes, integrations
      settings/               # dedicated settings route + backup/restore
    components/               # Primitives, NumberBadge, shared Section primitives
    services/                 # api, cache, preferences, local-vault, data-saver
    theme/                    # tokens, web-scroll
```

Existing `src/features/*` screens move into `src/sections/<id>/` incrementally. The shell imports only the section registry, so opening Home does not evaluate Circles or Forums code. Use lazy section loading on web once bundle size justifies it; keep the first paint of Home/Reels out of the lazy chunk.

**Section contract**

```ts
export interface SectionDefinition {
  id: "home" | "reels" | "circles" | "forums" | "events" | "hub" | "inbox" | "settings";
  title: string;
  icon: IoniconName;
  status: "live" | "soon";
  placement: "core" | "more";
  cacheNamespace: string;
  component: React.ComponentType<SectionProps>;
}
```

Every section implements the same five UI states: **skeleton**, **content**, **empty**, **offline/cached**, **error with retry**. Offline and empty states never look like errors.

### 3.2 API conventions

- Base path stays `/v1`. Auth uses existing `authenticate` / `optionalAuthenticate`.
- Lists use cursor pagination: request `?cursor=&limit=`, response `{ items, nextCursor }`. Never offset-page user-generated feeds.
- All write routes validate with `zod`, enforce age and membership server-side, and accept `Idempotency-Key` for offline replay. Section models keep a `clientId` where the client queues writes.
- Single resources return the resource object; mutations return the updated DTO and never raw Prisma rows containing hidden fields.
- Every content item may include:
  ```ts
  interface TrustBadge {
    level: "curated" | "verified" | "community" | "external" | "caution";
    label: string;           // "Curated by Vyzu", "Trusted creator", "via PeerTube"
    source?: string;         // external host or "Vyzu"
  }
  ```
- `variant=saver` is accepted by every list/detail route. It returns text-first DTOs with smaller or omitted media. Clients also send `X-Vyzu-Data-Saver: 1` so non-`variant` requests can be downgraded at the edge if needed.
- External fetches happen only through server adapters with allowlists and Redis caches. Clients never submit arbitrary upstream instance URLs (SSRF prevention).
- New response fields are additive. Existing mobile builds must survive the rollout of any new section.

### 3.3 Safety and age tiers

Existing enum values and behavior stay authoritative: `UNVERIFIED`, `UNDER_13`, `TEEN_13_17`, `ADULT_18_PLUS`. `age.service.ts` computes the tier from birth year and enforces the 24-hour cooldown on restricted-tier changes.

**Global gate (applies before tier rules)**

- Reject `nsfw=true`, any non-zero NSFW flag, adult/sexual keywords, adult link domains, and unsafe media labels.
- Scan titles, bodies, captions, alt text, tags, link previews, and uploaded media metadata on write. External content is filtered before Redis cache write and re-checked on read.
- Remove blocked content from every listing, search, detail, feed, notification preview, and share preview. A blocked item cannot be reached by direct ID.
- Reports create `Report` rows with a section-specific target type; actioning a report re-runs the same gate.
- CSV/JSON exports, `.vyzu` backups, and push/email previews never include removed content.

| Surface | `UNDER_13` | `TEEN_13_17` | `UNVERIFIED` (strict default) | `ADULT_18_PLUS` |
| --- | --- | --- | --- | --- |
| **Home** | Native safe feed only; no external cards; slop filter on | Native + safe-category external; no NSFW | Same strict safe-category external behavior | All safe sources; still zero NSFW |
| **Reels** | Native videos from followed/curated accounts only; no external reels | Native + safe-category PeerTube; no NSFW | Safe external only; zero NSFW | Safe-category rule may relax for non-sexual categories; NSFW gate never relaxes |
| **Circles** | Blocked | Invite-only; no public discovery | Must verify age before creating/joining | Full; invite-only still mandatory |
| **Forums** | Blocked | Native write + curated safe external read; no external write | Read curated feeds; verify before posting | Full native write + curated external read; zero NSFW |
| **Events** | Blocked | RSVP to public/online events only; no hosting; coarse location only | Read public events; verify before RSVP/hosting | Host and RSVP; zero NSFW |
| **Hub** | Blocked | Teen-safe free apps/agents only; permission consent required | Browse curated safe catalog; verify before install | All published free apps/agents |
| **Inbox** | Accepted contacts only; request firewall on | Request firewall on; no stranger media autoload | Standard request firewall | Full; zero NSFW still applies |
| **Settings** | Can view effective safety tier; cannot disable safety | Same | Prompt to verify; cannot disable safety | Same |

Guests remain `UNVERIFIED` for safety filtering and can access only public Reels preview (server-enforced 20-reel quota) and public event invite previews.

### 3.4 Offline cache and 4G Data-Saver

**Preference**

- Add `dataSaver: "auto" | "on" | "off"` to `Preferences` and `UserSettings.dataSaverMode`.
- Expose `useDataSaver()` returning `{ enabled, mode, setMode }`.
- `AUTO` resolves to ON when `navigator.connection?.saveData === true`, `effectiveType` is `slow-2g`, `2g`, or `3g`, or the native network adapter reports a metered/cellular connection. Explicit ON/OFF overrides detection. Detection failure falls back to OFF.
- Settings labels this **Data-Saver (4G)** and explains exactly what it changes.

**Client cache**

- Store user-specific snapshots encrypted via `local-vault.ts`; add section namespaces: `home`, `circles`, `forums`, `events`, `hub`.
- Cache only the first page plus stable reference data (topics, communities, installed apps, RSVP state, upcoming events). Never cache a feed page in plaintext AsyncStorage.
- Show `Offline · saved <relative time>` and disable refresh-triggered network spinners. Queued writes show `Waiting to sync`; flush on reconnect in order; server idempotency prevents duplicates.
- Cached content is still re-filtered by the server when fresh data arrives. A cached card that was later removed disappears on the next successful fetch and on report action.

**Server `variant=saver`**

| Section | Saver page size | Media behavior | Offline first page |
| --- | --- | --- | --- |
| Home | 10 items | Text first; one 480px thumbnail max; no video preview; no external image preload | Latest calm feed + topics |
| Reels | 8 items | Poster only; no preload; tap to play lower rendition | Last captions/metadata only, no offline video |
| Circles | 20 envelopes | No audio autodownload; no images unless tapped | Recent decrypted view held in memory; envelope cache in vault |
| Forums | 15 posts / 20 comments | No link-preview images unless tapped; text-only previews | Followed communities + first thread page |
| Events | 12 events | No cover images or map tiles; date/time/location text first | Upcoming events + my RSVP state |
| Hub | 12 listings | Icons only (96px); cover/screenshots on tap | Installed/pinned apps + catalog first page |
| Inbox | 25 messages | Attachments on tap; voice notes on tap | Existing vault cache |
| Settings | n/a | No change | Preferences + backup state |

### 3.5 60fps baseline (applies to every section)

- Vertical scrolling is one virtualized `FlatList`/`SectionList` (or a single `ScrollView` only for short, fixed screens). Never nest same-direction virtualized lists.
- Row components are `memo`-wrapped with stable keys and stable callbacks. No new object/array props inside render loops.
- Media has fixed aspect ratio or explicit dimensions so scroll height never jumps after load. Lazy-mount offscreen media.
- No live blur over scrolling content on web. `GlassSurface` already skips `BlurView` on web; keep it that way.
- Entrance animation runs once per item mount, not on every scroll tick. Respect reduced motion. No `onScroll` state updates except low-frequency viewability callbacks.
- Every scroll container has constrained ancestors with `minHeight: 0`; web scroll surfaces use `webVerticalScrollStyle`.
- Manual check in Safari Responsive Mode at 320px and 390px width, and on a mid-range Android device: no long task over 50ms while scrolling, no blank flash on fast fling, no bottom-bar overlap with the last row.

### 3.6 Refresh, realtime, and notifications

- Each section refresh is independent. Do not refetch Home when switching to Events.
- Realtime subscriptions are scoped: Inbox and Circles rooms subscribe only while mounted; Forums/Home/Events/Hub use polling or pull-to-refresh, not always-on sockets.
- Push/email notifications use `NotificationKind` and deep-link to the owning section. Notification bodies for Circles never include decrypted message text.

---

## 4. Home — calm feed, curated topics, AI-slop filter

### 4.1 Screen anatomy

- Header: `Home`, a calm-mode line (`A quieter feed, ordered by people you follow`), and a compact **AI-slop filter** toggle with a count of hidden items.
- Segmented rail: `Following` (default chronological/ranked-by-follow) and `Topics` (human-curated collections). No "For You" engagement engine in v1 of this section.
- Curated topic cards (max 8 visible, horizontally scrollable or wrapped grid) with `Curated by Vyzu` label and follow button.
- Feed cards: native posts first; external cards are labelled `via Bluesky` / `via PeerTube`; every card can show a `TrustBadge`.
- When the slop filter hides items, show a non-blocking footer: `12 low-quality or AI-generated items hidden` with `Show anyway` that reveals them for that session only.

### 4.2 Backend routes

| Method & path | Auth | Status | Purpose |
| --- | --- | --- | --- |
| `GET /v1/feed/home` | required | **new** | Unified calm feed. Query: `cursor`, `limit` (max 30; saver max 10), `mode=calm\|following\|topics`, `topic=slug`, `hideAiSlop=true\|false`, `variant=saver`. Returns `{ items, nextCursor, hiddenCount, topics, meta }`; items are discriminated by `kind: "post" \| "bluesky" \| "peertube"`. |
| `GET /v1/feed/topics` | required | **new** | Curated topics with `isFollowing`, `postCount`, `coverMedia`. |
| `GET /v1/feed/topics/:slug` | required | **new** | Human-curated items for one topic; same item envelope and saver behavior. |
| `PUT /v1/feed/topics/:slug/follow` | required | **new** | Follow a topic via `UserTopicInterest`. |
| `DELETE /v1/feed/topics/:slug/follow` | required | **new** | Unfollow; removes `UserTopicInterest` row. |
| `GET /v1/feed/preferences` | required | **new** | `{ hideAiSlop, calmMode, showExternal, mutedTopics }`. |
| `PUT /v1/feed/preferences` | required | **new** | Update the above; also mirrored in encrypted local vault. |
| `POST /v1/feed/topics/:slug/items` | curator capability | **new** | Add a native post or external snapshot to a curated topic. Writes `FeedTopicItem` + audit fields. |
| `DELETE /v1/feed/topics/:slug/items/:itemId` | curator capability | **new** | Remove from topic (soft `removedAt`); never deletes the native post. |
| `GET /v1/feed` | required | existing | Legacy native feed. Keep unchanged for one release; frontend migrates to `/feed/home`, then mark deprecated. |
| `GET /v1/feed/bluesky`, `/feed/peertube`, `/feed/pixabay` | required | existing | Safe external sources used internally by `/feed/home`; also callable directly. |
| `POST /v1/feed/peertube/report`, `/feed/external/report` | required | existing | Existing external reports. |
| `POST /v1/posts/:postId/report` | required | **new** | Native post report with `ReportTargetType.POST`. |

`GET /v1/feed/home` must not call external networks synchronously per request. It reads the existing cached external services, merges them with native candidates, applies the slop filter, and caches the response for a short TTL per viewer tier.

### 4.3 Prisma models

```prisma
enum ContentOrigin {
  HUMAN
  AI_ASSISTED
  AI_GENERATED
  UNKNOWN
}

enum FeedItemKind {
  POST
  BLUESKY
  PEERTUBE
  PIXABAY
}

// Extend existing Topic (also used by Forums)
model Topic {
  // existing: id, slug, label, createdAt, interests, preferences, groups
  description   String?   @db.VarChar(280)
  icon          String?   @db.VarChar(40)
  accent        String?   @db.VarChar(16)
  isCurated     Boolean   @default(false)
  isForum       Boolean   @default(false)
  isActive      Boolean   @default(true)
  sortOrder     Int       @default(0)
  curatedAt     DateTime? @db.Timestamptz(6)
  feedItems     FeedTopicItem[]
  forumPosts    ForumPost[]
  forumSources  ForumSource[]
  @@index([isCurated, isActive, sortOrder])
}

// Extend existing Post
model Post {
  // existing fields stay
  contentOrigin ContentOrigin @default(HUMAN)
  slopScore     Float?
  slopSignals   Json?
  @@index([contentOrigin, publishedAt])
}

// Extend existing UserSettings
model UserSettings {
  // existing fields stay
  hideAiSlop Boolean @default(true)
  calmHome   Boolean @default(true)
}

model FeedTopicItem {
  id             String       @id @default(cuid())
  topicId        String
  kind           FeedItemKind
  postId         String?
  externalSource String?      @db.VarChar(24)   // BLUESKY | PEERTUBE | PIXABAY
  externalId     String?      @db.VarChar(160)
  snapshot       Json?        // sanitized external card; refreshed from source cache
  editorNote     String?      @db.VarChar(240)
  position       Int          @default(0)
  publishedAt    DateTime     @default(now()) @db.Timestamptz(6)
  expiresAt      DateTime?    @db.Timestamptz(6)
  removedAt      DateTime?    @db.Timestamptz(6)
  createdById    String
  createdAt      DateTime     @default(now()) @db.Timestamptz(6)
  topic          Topic        @relation(fields: [topicId], references: [id], onDelete: Cascade)
  @@index([topicId, removedAt, position, publishedAt])
  @@index([kind, externalSource, externalId])
}
```

**Slop score:** computed by a Vyzu-owned heuristic service after the safety gate: template/engagement-bait phrases, hashtag stuffing, low lexical diversity, near-duplicate text fingerprinting, excessive emoji density, and self-declared AI origin. `hideAiSlop=true` hides `AI_GENERATED` items and items at or above the configured score threshold (default `0.72`). It never hides content for moderation reasons; safety filtering is separate and cannot be turned off. False-positive reports feed a review queue. The migration backfills existing rows with `contentOrigin = 'AI_GENERATED'` where `isAiGenerated = true`; all other existing rows stay `HUMAN` until scored.

### 4.4 Safety and age-tier rules

- External cards come only from the existing Bluesky/PeerTube/Pixabay services, so the zero-NSFW gate and allowlists apply unchanged.
- `UNDER_13`: native safe feed only; external cards are omitted even if a topic contains them. Topic items pointing at external sources return nothing.
- `TEEN_13_17` / `UNVERIFIED`: safe-category external cards only, filtered before merge. `ADULT_18_PLUS`: same zero-NSFW gate, no sexual content.
- Curated topics are chosen by a Vyzu curator role; curation is not a moderation bypass. A removed post disappears from topic feeds on the next read.
- Sponsored or AI-generated content never masquerades as human-curated; origin and trust badges are always shown.

### 4.5 Offline and 4G Data-Saver behavior

- Cache the first calm page, topic list, and `hideAiSlop` setting in the encrypted vault. On offline boot, show `Offline · saved feed`; queue reactions/saves with idempotency.
- `variant=saver`: 10 items, no video preview, at most one 480px thumbnail, external previews as text + favicon-less source label. Do not request `/feed/peertube` preview assets on saver mode; use poster metadata only if the user taps.
- Switching the slop toggle re-filters locally from the already fetched page and persists the preference; no full reload.

### 4.6 60fps Safari/mobile scroll checklist

- [ ] One `FlatList` for the mixed feed; topic rail is the only horizontal `ScrollView`.
- [ ] `PostCard`, Bluesky card, and image block are `memo`-wrapped; `renderItem` is stable.
- [ ] External video cards render a poster and play button, never an iframe/player, until tapped.
- [ ] Images use fixed aspect-ratio containers; no layout change when media finishes loading.
- [ ] Slop toggle updates a single header/footer region, not every row's animation state.
- [ ] Entrance animation is disabled for rows beyond the first screen and respects reduced motion.
- [ ] Long feed test: 60+ cards fling without JS thread stalls or blank gaps in Safari Responsive Mode.

---

## 5. Reels — vertical short video

### 5.1 Screen anatomy

- Full-height vertical pager, one active reel at a time. Header: `Reels`, topic filter, guest quota pill (`7 free reels left`) or signed-in state.
- Active card overlays: creator, caption, `TrustBadge`, source attribution (`via PeerTube` when external), like/comment/save/share, and `Report`.
- `Auto-scroll` stays **off by default**. The existing daily limit preference remains user-controlled.
- Guest preview stays server-enforced at 20 distinct reels. Rewatching does not consume quota.

### 5.2 Backend routes

| Method & path | Auth | Status | Purpose |
| --- | --- | --- | --- |
| `GET /v1/reels` | optional | existing, extended | Public list/view. Add `cursor`, `source=for-you\|following`, `variant=saver`. Existing `topic`, `limit`, `topics`, `pixelfed`, `guest` fields stay. |
| `GET /v1/reels/quota` | optional | **new** | `{ authenticated, guest: { limit, used, remaining, requiresSignIn } }` for the visible counter. |
| `GET /v1/reels/:postId` | optional | **new** | Single-reel deep link with trust metadata and quota state. Enforces visibility and safety again. |
| `POST /v1/reels/:postId/view` | optional | existing | Records view; returns `403 GUEST_REEL_LIMIT_REACHED` with quota on the 21st distinct guest reel. |
| `GET /v1/reels/:postId/comments` | required | existing | Fetch reel comments. |
| `POST /v1/posts/:postId/comments` | required | existing | Create a comment (shared with native posts). |
| `PUT /v1/reels/:postId/save` | required | existing | Save reel. |
| `DELETE /v1/reels/:postId/save` | required | existing | Unsave reel. |
| `POST /v1/reels/sync` | required | existing | Force sync curated sources; rate-limited. |
| `POST /v1/reels/:postId/report` | required | **new** | Report native or external reel. |

**DTO additions:** `trust: TrustBadge`, `sourceKind: "vyzu" | "pixelfed" | "peertube"`, `dataSaver` media variants. No new table is required for the first pass; source metadata continues in `Post.metadata` read by `reels.service.ts`.

### 5.3 Prisma models

- **Existing and sufficient:** `Post` (`kind=VIDEO`), `Reel`, `ReelUsage`, `Comment`, `PostReaction`, `PostSave`, `Report`, `MediaAsset`.
- **Additive fields only if PeerTube items become first-class persisted reels:** `Reel.sourceKind` and `Reel.externalRef` (nullable). Until then, PeerTube cards come from the cached feed adapter and are mapped into `ReelDto` without database rows.
- Guest quota and view counters remain in Redis; do not add database rows for anonymous views.

### 5.4 Safety and age-tier rules

- Every native video is checked against the moderation gate before publish; external PeerTube/Pixelfed items pass the existing server filters before cache/read. No NSFW or sexual content for any tier.
- `UNDER_13`: native videos from followed/curated accounts only; no external reels; guest filter never overrides this.
- `TEEN_13_17` and `UNVERIFIED`: safe-category external reels only. `ADULT_18_PLUS` may relax only non-sexual category allowlists.
- Trust badge levels: curated Vyzu creator, verified creator, external PeerTube source, community Pixelfed source. Badge is display metadata, not a substitute for the safety gate.
- Report removes the item from the current session optimistically and writes a `Report`.

### 5.5 Offline and 4G Data-Saver behavior

- Never autoplay in Data-Saver mode. Show the poster, caption, and a tap-to-play button; load only the active player.
- On saver/cellular, prefer the lower rendition, `preload="metadata"` or none, and preload at most the next item's small poster.
- Page size drops from 30 to 8; no incidental `POST /view` for items merely scrolled past unless the threshold is met.
- Offline: show the last-viewed poster/caption from vault metadata with `Reels need a connection`; guest quota comes from the last known server value and is revalidated on reconnect. No offline video downloads in v1.

### 5.6 60fps Safari/mobile scroll checklist

- [ ] Only the visible player is mounted; unmount or pause players when viewability drops below the threshold.
- [ ] `FlatList` uses paging props and `getItemLayout` based on viewport height; `windowSize` stays small.
- [ ] No `BlurView`, no blurred gradients behind video controls on web.
- [ ] Scroll position lives in native scroll; like/save/comment animations use Reanimated worklets and never drive list re-renders.
- [ ] Inline `PeerTubePlayer` is lazy-mounted only for the active item; external iframe is removed on swipe away.
- [ ] Comments sheet loads independently; opening it never remounts the pager.
- [ ] Guest quota pill updates from the `view` response without re-rendering offscreen cards.

---

## 6. Circles — invite-only encrypted rooms

### 6.1 Product decision

Circles replaces Hub Groups. It is not a renamed public group list: **there is no public discovery, no public join, and no public post route.** A circle is created private, and every member joins through a single-use-capable invite token.

**Threat model.** Circle content is client-encrypted before upload. The server stores ciphertext, IVs, membership, and minimal metadata (circle name, kind, member count, timestamps). A circle key (`CK`, AES-GCM-256) is generated on the creator's device and wrapped per member using the existing ECDH P-256 + AES-GCM primitives. Invite links carry a random token in the URL fragment; the creator wraps `CK` under a key derived from that token. The accepting client submits the token over TLS, unwraps `CK`, and wraps it to its own key envelope. This protects data at rest and in logs; it is not a claim of immunity from a compromised server delivering modified JavaScript. Plaintext is never written to server logs, analytics, push previews, or error reports.

### 6.2 Screen anatomy

- **Circles list:** My Circles grouped by `Family`, `Friends`, `College`, `Custom`; unread badge; `Create a circle` CTA; empty state explains invites.
- **Room:** header with circle name, member count, lock state; shared timeline mixing encrypted text posts and voice notes; composer for text/voice; members/invite sheet; report/leave controls.
- **Invite sheet:** pick role, expiry, max uses; generate link; copy/share. Key handoff happens on-device before sharing.
- **Join screen (`?section=circles&invite=...#token`):** preview circle name/kind/member count, explain encryption, accept, then unlock on-device.

### 6.3 Backend routes

All routes require auth. Membership is checked in the service layer, not just the UI.

| Method & path | Member role | Status | Purpose |
| --- | --- | --- | --- |
| `GET /v1/circles` | any member | **new** | My circles with kind, member count, unread count, last activity. |
| `POST /v1/circles` | creator | **new** | Create private circle, owner membership, and creator key envelope. Body includes `name`, `description?`, `kind`, `keyEnvelope`. |
| `GET /v1/circles/:circleId` | member | **new** | Circle metadata, my key envelopes, unread state. |
| `PATCH /v1/circles/:circleId` | owner/admin | **new** | Update name, description, kind, archive flag. Never accepts key material. |
| `DELETE /v1/circles/:circleId` | owner | **new** | Soft archive; members lose access. |
| `GET /v1/circles/:circleId/members` | member | **new** | Member list with roles, no key material. |
| `DELETE /v1/circles/:circleId/members/:userId` | self or admin | **new** | Leave/remove; sets `leftAt`; owner is prompted to rotate the key. |
| `POST /v1/circles/:circleId/invites` | admin | **new** | Store `tokenHash`, `wrappedCircleKey`, `wrapIv`, role/uses/expiry. Client generates raw token; server never sees it. |
| `GET /v1/circles/:circleId/invites` | admin | **new** | Invite metadata (no raw token, no key). |
| `DELETE /v1/circles/invites/:inviteId` | admin | **new** | Revoke invite. |
| `POST /v1/circles/invites/preview` | authenticated | **new** | Body `{ token }`; rate-limited; returns circle name/kind/member count and invite validity. |
| `POST /v1/circles/invites/accept` | authenticated | **new** | Body `{ token, keyEnvelope }`; validates hash/expiry/uses, creates membership and invitee key envelope atomically. |
| `GET /v1/circles/:circleId/key` | member | **new** | My active key envelopes for device sync. |
| `PUT /v1/circles/:circleId/key` | member | **new** | Upload an envelope for a new device of the same user. |
| `POST /v1/circles/:circleId/rotate-key` | admin | **new** | Publish a higher `keyVersion` and new envelopes for all remaining members after a removal. |
| `GET /v1/circles/:circleId/timeline` | member | **new** | Interleaved encrypted posts + voice notes; `cursor`, `limit` (saver max 20), `variant=saver`. |
| `POST /v1/circles/:circleId/posts` | member | **new** | Create encrypted post; `clientId` idempotency, `ciphertext`, `iv`, `alg`, `keyVersion`. |
| `PATCH /v1/circles/:circleId/posts/:postId` | author | **new** | Replace ciphertext/IV; bump `editedAt`. |
| `DELETE /v1/circles/:circleId/posts/:postId` | author or admin | **new** | Soft delete; client removes plaintext from local view. |
| `POST /v1/circles/:circleId/voice-notes` | member | **new** | Register an uploaded encrypted audio asset + encrypted caption/waveform payload. |
| `DELETE /v1/circles/:circleId/voice-notes/:voiceNoteId` | author or admin | **new** | Soft delete and eventually purge media. |
| `PUT /v1/circles/:circleId/read` | member | **new** | Update `lastReadAt` on membership. |
| `POST /v1/circles/:circleId/reports` | member | **new** | Report a target ID with optional plaintext excerpt supplied by the reporter. |
| `/v1/hub/groups*` | legacy | existing | Public legacy groups only; keep as compatibility aliases while old clients exist, then retire. No public route for Circles. |

### 6.4 Prisma models

```prisma
enum CircleKind {
  FAMILY
  FRIENDS
  COLLEGE
  CUSTOM
}

// Evolve existing Group as the Circle container (table name can stay "Group")
model Group {
  // existing fields stay
  kind           CircleKind @default(CUSTOM)
  isEncrypted    Boolean    @default(true)
  keyVersion     Int        @default(1)
  maxMembers     Int?       @default(50)
  archivedAt     DateTime?  @db.Timestamptz(6)
  lastActivityAt DateTime?  @db.Timestamptz(6)
  keyEnvelopes   CircleKeyEnvelope[]
  invites        CircleInvite[]
  circlePosts    CirclePost[]
  voiceNotes     CircleVoiceNote[]
  @@index([visibility, archivedAt, lastActivityAt])
}

model CircleKeyEnvelope {
  id         String    @id @default(cuid())
  circleId   String
  userId     String
  deviceId   String    @default("primary") @db.VarChar(80)
  wrappedKey String
  wrapIv     String
  alg        String    @default("ECDH-P256+AES-GCM-256") @db.VarChar(40)
  createdAt  DateTime  @default(now()) @db.Timestamptz(6)
  revokedAt  DateTime? @db.Timestamptz(6)
  circle     Group     @relation(fields: [circleId], references: [id], onDelete: Cascade)
  user       User      @relation(fields: [userId], references: [id], onDelete: Cascade)
  @@unique([circleId, userId, deviceId])
  @@index([userId, revokedAt])
}

model CircleInvite {
  id               String          @id @default(cuid())
  circleId         String
  createdById      String
  tokenHash        String          @unique @db.VarChar(64)
  role             GroupMemberRole @default(MEMBER)
  wrappedCircleKey String
  wrapIv           String
  maxUses          Int?            @default(20)
  usedCount        Int             @default(0)
  expiresAt        DateTime        @db.Timestamptz(6)
  revokedAt        DateTime?       @db.Timestamptz(6)
  createdAt        DateTime        @default(now()) @db.Timestamptz(6)
  circle           Group           @relation(fields: [circleId], references: [id], onDelete: Cascade)
  @@index([circleId, revokedAt, expiresAt])
}

model CirclePost {
  id         String    @id @default(cuid())
  circleId   String
  authorId   String
  clientId   String    @db.VarChar(64)
  ciphertext String
  iv         String    @db.VarChar(64)
  alg        String    @default("AES-GCM-256") @db.VarChar(40)
  keyVersion Int       @default(1)
  createdAt  DateTime  @default(now()) @db.Timestamptz(6)
  editedAt   DateTime? @db.Timestamptz(6)
  deletedAt  DateTime? @db.Timestamptz(6)
  circle     Group     @relation(fields: [circleId], references: [id], onDelete: Cascade)
  author     User      @relation(fields: [authorId], references: [id], onDelete: Cascade)
  @@unique([circleId, authorId, clientId])
  @@index([circleId, deletedAt, createdAt])
}

model CircleVoiceNote {
  id           String    @id @default(cuid())
  circleId     String
  authorId     String
  clientId     String    @db.VarChar(64)
  mediaAssetId String
  durationMs   Int
  ciphertext   String?   // encrypted caption + waveform payload
  iv           String?   @db.VarChar(64)
  alg          String?   @db.VarChar(40)
  keyVersion   Int       @default(1)
  createdAt    DateTime  @default(now()) @db.Timestamptz(6)
  deletedAt    DateTime? @db.Timestamptz(6)
  circle       Group     @relation(fields: [circleId], references: [id], onDelete: Cascade)
  author       User      @relation(fields: [authorId], references: [id], onDelete: Cascade)
  mediaAsset   MediaAsset @relation(fields: [mediaAssetId], references: [id], onDelete: Restrict)
  @@unique([circleId, authorId, clientId])
  @@index([circleId, deletedAt, createdAt])
}
```

**Existing model changes:** add `lastReadAt`, `mutedUntil`, `leftAt` to `GroupMember`; add `CIRCLE_POST` to `ReportTargetType`. Keep `Post.groupId` for legacy public groups only; new Circles do not store plaintext timeline posts in `Post`. Voice audio is uploaded through the existing media pipeline as client-encrypted bytes; `MediaAsset.metadata` records `{ encrypted: true, alg: "AES-GCM-256", circleId, keyVersion }` and skips server transcoding.

### 6.5 Safety and age-tier rules

- Zero NSFW/sexual content. E2EE prevents server scanning of body text, so safety relies on invite-only membership, caps (`maxMembers`, invite max uses/expiry), no public discovery, member reports, and account/circle suspension.
- Reports store only target IDs, reason, and optional reporter-supplied excerpt; never attempt to decrypt content. CSAM or imminent-harm reports follow an escalation path; circle creation and joins are logged as metadata for abuse response.
- `UNDER_13`: blocked entirely. `TEEN_13_17`: invite-only with age verification completed; no public discoverability; creator must be adult. `UNVERIFIED`: must verify age before creating or joining. `ADULT_18_PLUS`: full.
- Only the owner/admin can create or revoke invites. Invite tokens are hashed; raw tokens never appear in logs or analytics. Invite previews are rate-limited to stop token guessing.
- Removing a member marks their envelope revoked and prompts a key rotation; new posts use the new `keyVersion`. Old ciphertext remains unreadable to the removed member only for future content unless the circle rotates proactively after offboarding.

### 6.6 Offline and 4G Data-Saver behavior

- Room keys and the latest decrypted view are kept in memory; ciphertext envelopes and outbound queue items live in the encrypted vault. Never write plaintext circle content to plaintext storage.
- Offline: show cached timeline with `Offline · waiting to sync`; queue text posts and voice notes with `clientId`; show `Sending…`, `Sent`, `Failed · retry`. Voice audio is never auto-downloaded on cellular/saver; tap to fetch and decrypt.
- Data-saver timeline returns 20 envelopes and no media URLs; voice notes show duration/waveform placeholder and a download button. Text posts cost only ciphertext bytes.
- Decrypt only visible rows, off the render path where possible (Web Worker on web, `InteractionManager` batching on native). Cache decrypted text for the current session keyed by post ID.

### 6.7 60fps Safari/mobile scroll checklist

- [ ] Timeline is a `FlatList` with stable keys; voice-note waveform bars are static memoized views, not one animation per bar.
- [ ] Decryption is queued and batched; no `crypto.subtle` call during scroll or inside `renderItem` on every pass.
- [ ] Only one voice note plays at a time; stop and release audio on row recycle/unmount.
- [ ] Images and voice notes have fixed heights before media resolves.
- [ ] Invite and member sheets are separate modals, not part of the timeline list.
- [ ] Key rotation and invite acceptance show progress in the sheet without re-rendering the room.
- [ ] Long room test (500+ envelopes) flings smoothly; no plaintext or key material appears in logs, state debuggers, or crash reports.

---

## 7. Forums — topic communities, links, upvotes, nested threads

### 7.1 Product decision

Forums are **Vyzu-native topic communities** backed by the shared `Topic` taxonomy. Native posts support link or text submissions, votes, and nested comments. Curated external communities come from an allowlisted, keyless Lemmy adapter. External threads are **read-only in Vyzu**: voting or commenting does not federate back and must never imply it does. External cards always show `via Lemmy · <community>@<host>` and open a read-only thread with attribution.

### 7.2 Screen anatomy

- **Discover:** topic community cards with icon, name, member/post counts, `Native` or `Curated` pill, follow button, and a `Following / All / Native / Curated` filter.
- **Community feed:** sort `Hot / New / Top`; cards show title, domain for links, score, comment count, author/source, and trust badge.
- **Thread:** title, link card or body, vote rail, nested comments with depth cap and collapse, reply composer for native threads, read-only notice for external threads.
- **Composer:** `Link` or `Text`, community picker, title, URL with validation/preview, body, preview before publish.

### 7.3 Backend routes

| Method & path | Auth | Status | Purpose |
| --- | --- | --- | --- |
| `GET /v1/forums/communities` | required | **new** | Paged communities; `q`, `filter=all\|following\|native\|curated`. |
| `POST /v1/forums/communities` | required | **new** | Create a native community (`Topic.isForum=true`). Age-gated; slug immutable. |
| `GET /v1/forums/communities/:slug` | required | **new** | Community header, follow state, source info, counts. |
| `PUT /v1/forums/communities/:slug/follow` | required | **new** | Follow via `UserTopicInterest`. |
| `DELETE /v1/forums/communities/:slug/follow` | required | **new** | Unfollow. |
| `GET /v1/forums/communities/:slug/posts` | required | **new** | Community feed; `sort=hot\|new\|top`, cursor, `variant=saver`. Merges native rows with normalized allowlisted external items. |
| `POST /v1/forums/communities/:slug/posts` | required | **new** | Native link/text post. `Idempotency-Key` supported. |
| `GET /v1/forums/feed` | required | **new** | Cross-community feed; `filter=following\|all\|curated`, `sort=hot\|new`, cursor. |
| `GET /v1/forums/posts/:postId` | required | **new** | Thread detail. `postId` is opaque; external IDs resolve only through `ForumSource`. |
| `PATCH /v1/forums/posts/:postId` | author | **new** | Edit native text/body; link URL edits require re-validation. |
| `DELETE /v1/forums/posts/:postId` | author | **new** | Soft delete native post. |
| `GET /v1/forums/posts/:postId/comments` | required | **new** | Flattened nested comments; `sort=top\|new`, `parentId?`, cursor. |
| `POST /v1/forums/posts/:postId/comments` | required | **new** | Native reply; body + optional `parentId`. External posts return `403 EXTERNAL_READ_ONLY`. |
| `PATCH /v1/forums/comments/:commentId` | author | **new** | Edit native comment. |
| `DELETE /v1/forums/comments/:commentId` | author | **new** | Soft delete; keeps tombstone for thread shape. |
| `PUT /v1/forums/posts/:postId/vote` | required | **new** | Body `{ value: 1 \| -1 \| 0 }`; `0` clears the vote. Native only. |
| `PUT /v1/forums/comments/:commentId/vote` | required | **new** | Same for native comments. |
| `POST /v1/forums/report` | required | **new** | Body `{ targetType: "FORUM_POST" \| "FORUM_COMMENT", targetId, reason, details? }`. |
| `POST /v1/forums/sources` | curator capability | **new** | Add/disable a curated external community mapping. |
| `/v1/forums/external/*` | — | **not exposed** | No arbitrary URL fetch endpoint. External calls are server-internal only. |

**External adapter rules**

- `ForumSource` allowlists `instanceHost` + `communityName`; requests are keyless GETs to the public API. No API keys or user credentials are sent upstream.
- Default to Lemmy v3-compatible public endpoints and keep the URL/DTO mapping behind `lemmy.adapter.ts` so v4 can be supported without changing Vyzu DTOs. Do not copy Lemmy source or UI.
- Normalize upstream fields into Vyzu DTOs. Never render upstream HTML; strip to plain text, keep title/url/score/counts/author/community/timestamps.
- Sort: `new` by `publishedAt`; `top` by score; `hot` by Vyzu's own `log10(max(score,1)) + ageDecay` function (same formula as native) so native and external items sort consistently.
- Cache normalized pages in Redis (5-minute fresh TTL, 24-hour stale-if-error). Filter before writing cache and again before returning.

### 7.4 Prisma models

```prisma
enum ForumPostKind {
  LINK
  TEXT
}

model ForumPost {
  id            String        @id @default(cuid())
  topicId       String
  authorId      String
  kind          ForumPostKind
  title         String        @db.VarChar(240)
  body          String?       @db.VarChar(10000)
  url           String?       @db.VarChar(2048)
  linkHost      String?       @db.VarChar(160)
  linkTitle     String?       @db.VarChar(240)
  linkSummary   String?       @db.VarChar(500)
  linkMediaId   String?
  score         Int           @default(0)
  upvotes       Int           @default(0)
  downvotes     Int           @default(0)
  commentCount  Int           @default(0)
  publishedAt   DateTime      @default(now()) @db.Timestamptz(6)
  createdAt     DateTime      @default(now()) @db.Timestamptz(6)
  updatedAt     DateTime      @updatedAt @db.Timestamptz(6)
  deletedAt     DateTime?     @db.Timestamptz(6)
  topic         Topic         @relation(fields: [topicId], references: [id], onDelete: Cascade)
  author        User          @relation(fields: [authorId], references: [id], onDelete: Cascade)
  comments      ForumComment[]
  votes         ForumPostVote[]
  @@index([topicId, deletedAt, publishedAt])
  @@index([topicId, deletedAt, score])
  @@index([authorId, publishedAt])
}

model ForumComment {
  id         String         @id @default(cuid())
  postId     String
  authorId   String
  parentId   String?
  path       String         @db.VarChar(255) // e.g. "0001.0004.0009"
  depth      Int            @default(0)
  body       String         @db.VarChar(10000)
  score      Int            @default(0)
  upvotes    Int            @default(0)
  downvotes  Int            @default(0)
  createdAt  DateTime       @default(now()) @db.Timestamptz(6)
  updatedAt  DateTime       @updatedAt @db.Timestamptz(6)
  deletedAt  DateTime?      @db.Timestamptz(6)
  post       ForumPost      @relation(fields: [postId], references: [id], onDelete: Cascade)
  author     User           @relation(fields: [authorId], references: [id], onDelete: Cascade)
  parent     ForumComment?  @relation("CommentParent", fields: [parentId], references: [id], onDelete: Cascade)
  children   ForumComment[] @relation("CommentParent")
  votes      ForumCommentVote[]
  @@index([postId, path])
  @@index([postId, createdAt])
  @@index([parentId])
}

model ForumPostVote {
  postId    String
  userId    String
  value     Int // +1 or -1; removed row means no vote
  createdAt DateTime @default(now()) @db.Timestamptz(6)
  updatedAt DateTime @updatedAt @db.Timestamptz(6)
  post      ForumPost @relation(fields: [postId], references: [id], onDelete: Cascade)
  user      User      @relation(fields: [userId], references: [id], onDelete: Cascade)
  @@id([postId, userId])
}

model ForumCommentVote {
  commentId String
  userId    String
  value     Int
  createdAt DateTime @default(now()) @db.Timestamptz(6)
  updatedAt DateTime @updatedAt @db.Timestamptz(6)
  comment   ForumComment @relation(fields: [commentId], references: [id], onDelete: Cascade)
  user      User         @relation(fields: [userId], references: [id], onDelete: Cascade)
  @@id([commentId, userId])
}

model ForumSource {
  id            String   @id @default(cuid())
  topicId       String
  instanceHost  String   @db.VarChar(253) // allowlisted, https only, no path
  communityName String   @db.VarChar(120)
  displayName   String   @db.VarChar(160)
  isActive      Boolean  @default(true)
  lastSyncedAt  DateTime? @db.Timestamptz(6)
  createdAt     DateTime @default(now()) @db.Timestamptz(6)
  updatedAt     DateTime @updatedAt @db.Timestamptz(6)
  topic         Topic    @relation(fields: [topicId], references: [id], onDelete: Cascade)
  @@unique([instanceHost, communityName])
  @@index([topicId, isActive])
}
```

**Existing changes:** extend `Topic` from §4.3 (`isForum`, description, icon, accent); add `FORUM_POST` and `FORUM_COMMENT` to `ReportTargetType`; reuse `UserTopicInterest` for following. Vote counts are denormalized on posts/comments and updated in the same transaction as the vote row; a migration-level `CHECK (value IN (-1, 1))` protects vote rows. Path segments use zero-padded sequence numbers; replies to deleted comments show a tombstone, not orphaned children.

### 7.5 Safety and age-tier rules

- Native writes pass the global moderation gate; URL posts allow only `https://`, reject credentialed URLs and non-public hosts, strip tracking parameters, and never fetch user-supplied URLs from the API process without the SSRF-safe preview service.
- External communities are curated allowlist rows only. Reject upstream `nsfw=true` communities/posts, adult domains, and blocked keywords before caching. If a community later turns NSFW, disable the `ForumSource` and stop serving cached items immediately.
- `UNDER_13`: Forums blocked. `TEEN_13_17`: native read/write in moderated communities and curated safe external read; no external write. `UNVERIFIED`: read curated feeds; verify age before posting/voting. `ADULT_18_PLUS`: same zero-NSFW gate, no sexual content.
- Moderation removes posts/comments from every sort and detail view. Vote manipulation protection: one row per user/target, rate limits, optional minimum-account-age rule before downvoting.

### 7.6 Offline and 4G Data-Saver behavior

- Cache followed communities and the first page of each followed community/thread in the vault. Offline: read cached threads with a `saved` timestamp; queue native posts, comments, and votes with idempotency keys; replay in order. External threads are read-only even when cached.
- `variant=saver`: 15 posts / 20 comments; link previews are text-only (`linkHost`, `linkTitle`, `linkSummary`), images omitted until tapped. No external comment pages beyond the first cached page.
- Offline vote needs the previous score for optimistic display; reconcile from the mutation response. Never let a queued vote block reading.

### 7.7 60fps Safari/mobile scroll checklist

- [ ] Thread comments are flattened into a single `FlatList` of visible rows with `depth` indentation capped visually at 6; deeper replies show `Continue thread`.
- [ ] Collapsed comments remove descendants from the data array; expand does not animate the whole list.
- [ ] Comment rows are memoized; indentation is a style value, not nested wrapper views per level.
- [ ] External content renders as plain text/link cards, never inside a WebView.
- [ ] Link preview images are fixed aspect ratio and only mounted after tap/expand.
- [ ] Vote buttons update a single row via local state or optimistic cache, not a full feed refetch.
- [ ] Sorting or following changes replace the list with skeleton rows; no overlapping scroll animations.

---

## 8. Events — create, RSVP, reminders, invite links

### 8.1 Product decision

Events becomes its own section from the existing `Event` and `EventRsvp` foundation. Create/list/RSVP move out of Hub. New capability: explicit visibility, capacity + waitlist, reminder preferences, timezone-safe display, and hashed invite tokens for shareable links.

### 8.2 Screen anatomy

- **Discover:** upcoming events list with segmented filters `Upcoming`, `Hosting`, `Going`, `Interested`; search; date range; optional coarse location filter. Event cards show date badge, title, host, time range in local timezone, location/online chip, attendee count, and my RSVP state.
- **Detail:** full date/time with timezone, host, cover, description, place/online link (address only for `GOING`), attendee faces/counts, capacity/waitlist state, RSVP segmented control (`Interested`, `Going`, `Not going`), reminder chips, share button.
- **Create/Edit:** title, description, start/end, timezone, online URL or place, visibility, capacity toggle, cover image. Capacity and waitlist settings only when capacity is enabled.
- **Share:** creates/reuses a shareable invite link with preview metadata; `Copy link`, `Share`, `Add to calendar` (ICS) and `Remind me` controls.

### 8.3 Backend routes

| Method & path | Auth | Status | Purpose |
| --- | --- | --- | --- |
| `GET /v1/events` | required | **new** | `scope=discover\|hosting\|going\|interested`, `from`, `to`, `lat`, `lng`, `distanceKm`, cursor, `variant=saver`. Replaces `/hub/events` list. |
| `POST /v1/events` | required | **new** | Create event. Host must be adult. Validates end > start, IANA timezone, and online URL scheme. |
| `GET /v1/events/:eventId` | optional | **new** | Detail. `PUBLIC` readable; `INVITE_ONLY` requires invite token/membership; `CIRCLE` requires circle membership. Invite token may be supplied as `X-Vyzu-Event-Invite`. |
| `PATCH /v1/events/:eventId` | host | **new** | Edit metadata/time/location/visibility; reschedules pending reminders. |
| `DELETE /v1/events/:eventId` | host | **new** | Cancel (`status=CANCELLED`), cancel reminders, notify RSVPs. |
| `POST /v1/events/:eventId/rsvp` | required | existing path, **moved** | `{ status: GOING\|INTERESTED\|NOT_GOING, plusOnes? }`. Enforces capacity transactionally; may store `WAITLISTED` when full. |
| `DELETE /v1/events/:eventId/rsvp` | required | **new** | Clear my RSVP; promotes the first waitlisted RSVP when a `GOING` spot opens. |
| `GET /v1/events/:eventId/attendees` | required | **new** | `status=GOING\|INTERESTED`, cursor. Visible to host and attendees; never exposes private addresses or emails. |
| `GET /v1/events/:eventId/reminders` | required | **new** | My reminder preferences for this event. |
| `PUT /v1/events/:eventId/reminders` | required | **new** | Replace my reminder set. Allowed offsets: `1440` (1 day) and `60` (1 hour) minutes; channels `PUSH`, `EMAIL`, `IN_APP`. |
| `DELETE /v1/events/:eventId/reminders` | required | **new** | Remove all my reminders for the event. |
| `POST /v1/events/:eventId/invites` | host | **new** | Create hashed invite token for `INVITE_ONLY` events or a share link for `PUBLIC` events. Optional `maxUses`, `expiresInHours`; raw token returned once. |
| `GET /v1/events/:eventId/invites` | host | **new** | Invite metadata only (no raw tokens). |
| `DELETE /v1/events/invites/:inviteId` | host | **new** | Revoke invite. |
| `POST /v1/events/invites/preview` | optional | **new** | `{ token }`; rate-limited preview for the invite landing page. |
| `POST /v1/events/invites/accept` | required | **new** | `{ token, status? }`; accepts invite and upserts RSVP (`INTERESTED` default). |
| `GET /v1/events/:eventId/calendar.ics` | optional | **new** | ICS export; honors event visibility and invite token. |
| `POST /v1/events/:eventId/report` | required | **new** | Report event to moderation. |
| `/v1/hub/events*` | required | existing | Delegate to the Events service for one release; no duplicated logic. |

**RSVP state machine**

```
none ──POST GOING/INTERESTED/NOT_GOING──▶ stored state
GOING ──POST GOING when at capacity──▶ WAITLISTED (if allowWaitlist, else 409 EVENT_FULL)
WAITLISTED ──a GOING seat opens (cancel / NOT_GOING / plusOnes decrease)──▶ GOING + notify
any ──DELETE /rsvp──▶ none
NOT_GOING ──POST GOING/INTERESTED──▶ stored state
```

Capacity counts `GOING` RSVPs plus `plusOnes`. Use a transaction with a row lock on the `Event` row (`SELECT ... FOR UPDATE` via `$queryRaw` inside `prisma.$transaction`) to avoid overbooking. `INTERESTED` and `NOT_GOING` never consume capacity. Reminders are canceled or rescheduled when RSVP or start time changes.

### 8.4 Prisma models

```prisma
enum EventVisibility {
  PUBLIC
  INVITE_ONLY
  CIRCLE
}

enum EventStatus {
  SCHEDULED
  CANCELLED
  ENDED
}

enum ReminderChannel {
  PUSH
  EMAIL
  IN_APP
}

// Extend existing EventRsvpStatus
enum EventRsvpStatus {
  GOING
  INTERESTED
  NOT_GOING
  WAITLISTED
}

// Extend existing Event
model Event {
  // existing: id, hostId, title, description, coverMediaId, startsAt, endsAt,
  // locationName, locationLat, locationLng, onlineUrl, createdAt
  timezone         String          @default("UTC") @db.VarChar(64) // IANA name
  visibility       EventVisibility @default(PUBLIC)
  status           EventStatus     @default(SCHEDULED)
  capacity         Int?
  allowWaitlist    Boolean         @default(true)
  locationAddress  String?         @db.VarChar(500) // returned only to host + GOING
  circleId         String?         // CIRCLE visibility links to Group
  updatedAt        DateTime        @default(now()) @updatedAt @db.Timestamptz(6)
  circle           Group?          @relation(fields: [circleId], references: [id], onDelete: SetNull)
  invites          EventInvite[]
  reminders        EventReminder[]
  @@index([visibility, status, startsAt])
  @@index([circleId, startsAt])
}

// Extend existing EventRsvp
model EventRsvp {
  // existing: eventId, userId, status, createdAt
  plusOnes  Int      @default(0)
  note      String?  @db.VarChar(500)
  updatedAt DateTime @default(now()) @updatedAt @db.Timestamptz(6)
  @@index([eventId, status, createdAt])
}

model EventInvite {
  id          String    @id @default(cuid())
  eventId     String
  createdById String
  tokenHash   String    @unique @db.VarChar(64)
  maxUses     Int?
  usedCount   Int       @default(0)
  expiresAt   DateTime? @db.Timestamptz(6)
  revokedAt   DateTime? @db.Timestamptz(6)
  createdAt   DateTime  @default(now()) @db.Timestamptz(6)
  event       Event     @relation(fields: [eventId], references: [id], onDelete: Cascade)
  @@index([eventId, revokedAt])
}

model EventReminder {
  id            String          @id @default(cuid())
  eventId       String
  userId        String
  channel       ReminderChannel
  minutesBefore Int             // 1440 or 60
  scheduledFor  DateTime        @db.Timestamptz(6)
  sentAt        DateTime?       @db.Timestamptz(6)
  cancelledAt   DateTime?       @db.Timestamptz(6)
  createdAt     DateTime        @default(now()) @db.Timestamptz(6)
  event         Event           @relation(fields: [eventId], references: [id], onDelete: Cascade)
  user          User            @relation(fields: [userId], references: [id], onDelete: Cascade)
  @@unique([eventId, userId, channel, minutesBefore])
  @@index([scheduledFor, sentAt, cancelledAt])
}
```

**Relationship hygiene:** `User` gets `eventReminders EventReminder[]`; `Group` gets `events Event[]`. Make existing `Event.startsAt`/`endsAt` handling timezone-aware in API serialization: store UTC instants, return `timezone` plus ISO instants, render in the viewer's locale with an explicit timezone label when it differs from the event's timezone.

### 8.5 Safety and age-tier rules

- Zero NSFW/sexual content in titles, descriptions, cover images, links, and hosts' avatars. Cover media must pass media safety checks before publish; external online URLs allow only `https://` and are checked against blocked domains.
- `UNDER_13`: Events blocked. `TEEN_13_17`: browse public/online events and RSVP; cannot host; exact address never returned, only `locationName`/coarse area. `UNVERIFIED`: read public events; verify age before RSVP. `ADULT_18_PLUS`: host and RSVP.
- `CIRCLE` events require active circle membership and are returned only to members. `INVITE_ONLY` events return `404` without a valid invite token/membership. Address is never in list DTOs or previews.
- Report event hides it from the reporter immediately and creates a `Report`. Suspended/cancelled events cannot receive RSVPs or reminders.

### 8.6 Offline and 4G Data-Saver behavior

- Cache upcoming events (first page) and my RSVP/reminder state in the vault. Offline: read cached cards; queue RSVP changes with idempotency keys; show `RSVP saved · will sync`. On reconnect, replay and replace state with server response (including waitlist promotion).
- `variant=saver`: 12 events; no cover images, no map tiles, no attendee avatar strip; show date badge, title, time, place/online label, RSVP state. Maps/screenshots load only after tap.
- Reminder emails/push keep bodies short and never include private addresses; full details require opening the event.

### 8.7 60fps Safari/mobile scroll checklist

- [ ] Events list is one `FlatList`; month headers are computed from the items, not separate nested lists.
- [ ] Event cards use fixed heights or a small stable set of variants; date badge and text columns do not resize after image load.
- [ ] Cover images are lazy, fixed aspect ratio, omitted in saver mode.
- [ ] Map view is a separate modal/screen, never a live map inside scroll cards.
- [ ] RSVP control updates only its own card via optimistic state and reconciles with the server response.
- [ ] `Intl.DateTimeFormat` instances are memoized, not recreated per row render.
- [ ] Reminder chips and invite sheet are isolated modals; opening them does not remount the list.

---

## 9. Hub — free Apps & AI Agents

### 9.1 Product decision

Hub becomes the Play Store for **free** Vyzu apps and AI agents. Paid apps, in-app purchases, and listings are out of scope. Existing Marketplace `Listing` models and `/v1/hub/listings*` routes stay intact as a legacy surface in Hub's overflow while product decides whether Marketplace becomes a separate section. No Listing data is deleted.

### 9.2 Screen anatomy

- **Storefront:** search, category chips, segmented `Apps` / `Agents`, sort `Featured / Popular / New`. Cards show icon, name, tagline, `Free` pill, `APP` or `AGENT` badge, developer, trust badge.
- **App detail:** icon, name, tagline, description, screenshots (tap to load), version/release notes, permissions, age rating, ratings, developer, `Install` / `Open` / `Installed`, `Pin`, `Report`.
- **Agent detail:** adds `What this agent can do`, declared data access, model/provider disclosure, tools/permissions, and a mandatory consent sheet before first launch.
- **Install/consent sheet:** lists permissions in plain language, data leaving Vyzu, free-only status, age requirement; `Install` disabled until checked where required.
- **Developer studio:** create draft, edit metadata, create release with manifest, submit for review, view status/rejection reason.
- **My apps:** installed/pinned apps and agents; launch from here.
- **Marketplace (legacy):** overflow entry inside Hub only while existing data remains; no new Marketplace investment in this blueprint.

### 9.3 Backend routes

| Method & path | Auth | Status | Purpose |
| --- | --- | --- | --- |
| `GET /v1/hub/apps` | required | **new** | Catalog; `kind=APP\|AGENT`, `category`, `q`, `sort=featured\|popular\|new`, cursor, `variant=saver`. Filters by age tier and published status. |
| `GET /v1/hub/apps/:slug` | required | **new** | Detail with active release, permissions, rating summary, trust badge, viewer install/pin state. |
| `POST /v1/hub/apps` | required (adult) | **new** | Create draft app/agent. Manifest must declare `free: true`; any price field is rejected. |
| `PATCH /v1/hub/apps/:appId` | owner | **new** | Edit name/tagline/description/category/icon/cover. |
| `POST /v1/hub/apps/:appId/releases` | owner | **new** | Add a release (`version`, semver unique per app, `manifest`, `entryUrl?`, `changelog`). |
| `POST /v1/hub/apps/:appId/submit` | owner | **new** | Submit current release for review; `DRAFT → IN_REVIEW`. Only `IN_REVIEW` can be approved. |
| `POST /v1/hub/apps/:appId/moderate` | moderator capability | **new** | `{ decision: "APPROVE" \| "REJECT" \| "SUSPEND", reason }`; writes audit fields. |
| `GET /v1/hub/categories` | required | **new** | Curated category list with counts. |
| `PUT /v1/hub/apps/:appId/install` | required | **new** | Install; body `{ acceptedPermissions: string[], acceptedAt }`. Validates age tier and permission declaration. Increments install count idempotently. |
| `DELETE /v1/hub/apps/:appId/install` | required | **new** | Uninstall; decrements only on state transition. |
| `PUT /v1/hub/apps/:appId/pin` | required | **new** | Pin installed app/agent (max 6). |
| `DELETE /v1/hub/apps/:appId/pin` | required | **new** | Unpin. |
| `GET /v1/hub/installed` | required | **new** | Installed/pinned apps and agents, with update availability. |
| `POST /v1/hub/apps/:appId/launch` | required | **new** | Returns `{ launchUrl, deepLink, manifest, permissions }`; requires install + accepted permissions for agents; records `lastLaunchedAt`. Blocks suspended/removed/age-ineligible apps. |
| `GET /v1/hub/apps/:appId/reviews` | required | **new** | Paged reviews. |
| `PUT /v1/hub/apps/:appId/review` | required | **new** | Upsert one review per user per app `{ rating: 1..5, body? }`. |
| `DELETE /v1/hub/apps/:appId/review` | required | **new** | Remove own review. |
| `POST /v1/hub/apps/:appId/report` | required | **new** | Report app/agent. |
| `GET/POST /v1/hub/listings*`, `PUT/DELETE .../save`, `POST .../message-seller` | required | existing | Legacy Marketplace surface, unchanged. |
| `/v1/hub/groups*`, `/v1/hub/events*` | required | existing | Compatibility aliases only; retire after Circles and Events ship. |

**Manifest validation** is server-side and schema-versioned. Allowed manifest keys include `schemaVersion`, `kind`, `entryUrl` (https only), `deepLink` (vyzu scheme allowlist), `permissions[]`, `dataDisclosures[]`, `modelProvider?`, `externalDomains[]`. Unknown keys are rejected or ignored explicitly; no executable code is uploaded for v1. Launch returns a descriptor; Vyzu does not proxy third-party app traffic.

### 9.4 Prisma models

```prisma
enum HubAppKind {
  APP
  AGENT
}

enum HubAppStatus {
  DRAFT
  IN_REVIEW
  PUBLISHED
  SUSPENDED
  REMOVED
}

model HubApp {
  id             String       @id @default(cuid())
  slug           String       @unique @db.VarChar(80)
  ownerId        String
  kind           HubAppKind
  name           String       @db.VarChar(80)
  tagline        String       @db.VarChar(160)
  description    String       @db.VarChar(5000)
  category       String       @db.VarChar(60)
  iconMediaId    String?
  coverMediaId   String?
  status         HubAppStatus @default(DRAFT)
  currentVersion String?      @db.VarChar(32)
  manifest       Json         // validated, free-only, no secrets
  permissions    Json         // declared permissions for diffing on update
  minAgeTier     AgeTier      @default(TEEN_13_17)
  trustLevel     String       @default("community") @db.VarChar(24)
  installCount   Int          @default(0)
  ratingAvg      Float        @default(0)
  ratingCount    Int          @default(0)
  publishedAt    DateTime?    @db.Timestamptz(6)
  createdAt      DateTime     @default(now()) @db.Timestamptz(6)
  updatedAt      DateTime     @updatedAt @db.Timestamptz(6)
  owner          User         @relation("HubAppOwner", fields: [ownerId], references: [id], onDelete: Cascade)
  releases       HubAppRelease[]
  installs       HubInstall[]
  reviews        HubAppReview[]
  @@index([status, kind, category, publishedAt])
  @@index([status, installCount])
  @@index([ownerId, createdAt])
}

model HubAppRelease {
  id          String    @id @default(cuid())
  appId       String
  version     String    @db.VarChar(32)
  changelog   String?   @db.VarChar(2000)
  manifest    Json
  entryUrl    String?   @db.VarChar(2048)
  status      HubAppStatus @default(DRAFT)
  createdAt   DateTime  @default(now()) @db.Timestamptz(6)
  publishedAt DateTime? @db.Timestamptz(6)
  app         HubApp    @relation(fields: [appId], references: [id], onDelete: Cascade)
  @@unique([appId, version])
  @@index([appId, createdAt])
}

model HubInstall {
  appId           String
  userId          String
  acceptedPermissions Json
  pinned          Boolean   @default(false)
  installedAt     DateTime  @default(now()) @db.Timestamptz(6)
  lastLaunchedAt  DateTime? @db.Timestamptz(6)
  app             HubApp    @relation(fields: [appId], references: [id], onDelete: Cascade)
  user            User      @relation(fields: [userId], references: [id], onDelete: Cascade)
  @@id([appId, userId])
  @@index([userId, pinned, installedAt])
}

model HubAppReview {
  id        String   @id @default(cuid())
  appId     String
  userId    String
  rating    Int
  body      String?  @db.VarChar(2000)
  createdAt DateTime @default(now()) @db.Timestamptz(6)
  updatedAt DateTime @updatedAt @db.Timestamptz(6)
  app       HubApp   @relation(fields: [appId], references: [id], onDelete: Cascade)
  user      User     @relation(fields: [userId], references: [id], onDelete: Cascade)
  @@unique([appId, userId])
  @@index([appId, createdAt])
}
```

**Existing changes:** `User` gets `hubAppsOwned`, `hubInstalls`, `hubReviews` relations; `MediaAsset` gets icon/cover relations if dedicated media fields are added. `Listing` and its related models stay untouched. Add `HUB_APP` to `ReportTargetType`. `HubApp.minAgeTier` uses existing `AgeTier` values; a review or approval can never lower it below the safety policy.

### 9.5 Safety and age-tier rules

- Zero NSFW/sexual content in names, icons, covers, screenshots, descriptions, reviews, and linked launch destinations. All text and media pass the global gate before `IN_REVIEW` and at read time. Reject adult categories outright.
- Free-only: `manifest.free === true`; no price, billing, IAP, or subscription fields. A manifest that changes after approval requires re-review.
- Agents must disclose model provider, external domains, and data access; permissions are shown in plain language and require explicit acceptance. No silent install, no background launch, no hidden permission expansion on update.
- `UNDER_13`: Hub blocked. `TEEN_13_17`: published apps/agents with `minAgeTier <= TEEN_13_17`, no external link-only apps unless curated safe, permissions consent required. `UNVERIFIED`: curated safe catalog browsing; verify before install. `ADULT_18_PLUS`: all published apps/agents; zero NSFW still applies.
- Moderation can suspend an app immediately; installed copies stop launching from Vyzu but remain listed in `My apps` with `Unavailable`. Reviews are rate-limited and removable.

### 9.6 Offline and 4G Data-Saver behavior

- Cache installed/pinned apps and the first catalog page in the vault. Offline: browse cached catalog and `My apps`; launch shows `Needs a connection` unless the descriptor is purely local (not in v1). Queue reviews? No — require online for reviews/installs to keep consent and counts accurate.
- `variant=saver`: 12 cards, icons only, no cover image or screenshot preload; detail loads screenshots only after tap. No autoplay previews/videos.
- Catalog responses omit full manifests; manifests arrive only on detail/install/launch.

### 9.7 60fps Safari/mobile scroll checklist

- [ ] One `FlatList` per catalog view; `numColumns` changes only with breakpoint, not inside render.
- [ ] `HubAppCard` is memoized; icon is a fixed 56–64px image with placeholder color.
- [ ] Screenshots use a horizontal `FlatList` only inside the detail screen, lazy-mounted; no nested vertical lists.
- [ ] Saver mode never requests covers/screenshots.
- [ ] Install/pin/review actions update only the affected card state; catalog refetch happens in the background without clearing the list.
- [ ] Consent and review sheets are separate modals with fixed-height content.
- [ ] Category chips/filters update via list data replacement, not layout animation across the whole grid.

---

## 10. Inbox — fast encrypted DMs (existing)

### 10.1 Screen anatomy

Keep the existing Inbox and note rail. The dedicated section remains conversation list → thread, with request firewall tabs, voice/media messages, notes, and optional integrations. Add explicit offline queue state and read receipts only where already supported.

### 10.2 Backend routes

| Method & path | Auth | Status | Purpose |
| --- | --- | --- | --- |
| `GET /v1/inbox/conversations` | required | existing | Conversation list with request state and unread counts. |
| `POST /v1/inbox/conversations` | required | existing | Start direct/group conversation; request firewall applies. |
| `POST /v1/inbox/conversations/:conversationId/accept` | required | existing | Accept a pending request. |
| `POST /v1/inbox/conversations/:conversationId/block` | required | existing | Block conversation/sender. |
| `GET /v1/inbox/conversations/:conversationId/messages` | required | existing | Message page; add cursor limits if not already bounded. |
| `POST /v1/inbox/conversations/:conversationId/messages` | required | existing, extended | Send message/attachment reference; accept `clientId` for idempotency. E2EE payload handling stays client-side. |
| `PUT /v1/inbox/conversations/:conversationId/read` | required | **new** | Update membership `lastReadAt`. |
| `POST /v1/inbox/conversations/:conversationId/report` | required | **new** | Report message IDs by ID/reason; server does not attempt to decrypt. |
| `GET /v1/inbox/notes`, `POST /v1/inbox/notes` | required | existing | 24-hour notes. |
| `GET /v1/inbox/integrations/status`, `POST .../sync`, `POST .../verify`, Rocket.Chat token routes | required | existing | Existing connectors. |

Realtime message delivery stays on the existing Socket.IO gateway; section mounts subscribe once and clean up on blur/unmount.

### 10.3 Prisma models

```prisma
// Extend existing Message
model Message {
  // existing fields stay (body/ciphertext handling unchanged)
  clientId String? @db.VarChar(64)
  @@unique([conversationId, senderId, clientId])
}

// Extend existing ConversationMember
model ConversationMember {
  // existing fields stay
  lastReadAt DateTime? @db.Timestamptz(6)
}
```

Existing models reused: `Conversation`, `ConversationMember`, `Message`, `MessageMedia`, `MessageReaction`, `Note`, `Report`. Add `MESSAGE` already exists in `ReportTargetType`.

### 10.4 Safety and age-tier rules

- Zero NSFW/sexual content in profiles, notes, shared posts/reels, and unencrypted media metadata. E2EE message bodies are not server-readable; safety uses request firewall, contact graph, report/block, rate limits, and account suspension.
- `UNDER_13`: only accepted-contact conversations; requests from non-contacts are blocked by default. `TEEN_13_17`: request firewall on; media from non-contacts not autoloaded. Adults: standard request firewall. No tier relaxes the zero-NSFW rule.
- Unknown-sender messages stay in `Requests` until accepted; blocked conversations cannot be re-opened by the sender. Reports snapshot only IDs and reported metadata, never decrypted content.

### 10.5 Offline and 4G Data-Saver behavior

- Existing vault cache already stores conversations/messages/notes/drafts. Extend it with outbound queue entries keyed by `clientId`. Replay on reconnect; dedupe by the unique constraint.
- Data-Saver: text first, media/voice only on tap, 480px images, no autoplay; note rail loads no heavy media. Show `Queued`/`Sent` states in the thread.

### 10.6 60fps Safari/mobile scroll checklist

- [ ] Message list uses inverted/anchored `FlatList` with `maintainVisibleContentPosition` or equivalent; no full re-render when one message arrives.
- [ ] Message bubbles are memoized and decrypted off the render pass; cache decrypted text for the session.
- [ ] Images/voice notes have fixed dimensions and load on tap in saver/cellular mode.
- [ ] Keyboard avoidance does not re-layout the entire list on every keystroke.
- [ ] Typing/send animations are lightweight; no blur over scrolling messages.
- [ ] Switching conversations releases old subscriptions and scroll state; no duplicate sockets.

---

## 11. Settings — Age Gate, Data-Saver, Privacy Lab, `.vyzu`

### 11.1 Screen anatomy

Promote Settings from a modal sheet to a dedicated section while keeping the current sheet as quick access until the section ships.

- **Account & Age Gate:** current tier label (not birth year), verification CTA, cooldown explanation, link to safety rules.
- **Safety & moderation:** effective zero-NSFW status, AI-slop filter default, hidden tabs, blocked/muted summary.
- **Data-Saver (4G):** `Auto / Always on / Off`; shows what AUTO detected and exactly what changes (page sizes, media behavior).
- **Comfort:** theme, density, text size, send mode, Reels auto-scroll (off default), daily limit.
- **Privacy Lab:** E2EE key status/fingerprint, device/session list with revoke, local vault status, plain-language data summary, AI Helper opt-in (off by default), no ad tracking/contact scraping statement.
- **Backup & Restore (.vyzu):** export with passphrase (PBKDF2-SHA256 → AES-GCM), restore with ownership check, v1 compatibility, progress/error states.

### 11.2 Backend routes

| Method & path | Auth | Status | Purpose |
| --- | --- | --- | --- |
| `GET /v1/settings` | required | **new** | Server-synced settings: theme, density, reduced motion, push/email, `hideAiSlop`, `calmHome`, `dataSaverMode`. |
| `PATCH /v1/settings` | required | **new** | Update allowed server-synced settings; reject unknown keys and safety-disabling fields. |
| `GET /v1/auth/sessions` | required | **new** | List active sessions/devices for Privacy Lab. |
| `DELETE /v1/auth/sessions/:sessionId` | required | **new** | Revoke another session. |
| `POST /v1/profile/verify-age` | required | existing | Coarse age tier with rate limit + restricted-tier cooldown. |
| `GET /v1/auth/me` | required | existing | Profile and effective `ageTier`/key status. |
| `PUT /v1/auth/me/e2ee-key` | required | existing | Publish public E2EE key. |
| `POST /v1/profile/sync-identity` | required | existing | Verify identity/PN/SN after restore and online boot. |
| `.vyzu` export/restore | local only | existing local feature | **No server upload/download route.** Files stay zero-server-storage; sign-in remains server-validated. |

### 11.3 Prisma models and local schema

```prisma
enum DataSaverMode {
  AUTO
  ON
  OFF
}

// Extend existing UserSettings
model UserSettings {
  // existing + §4.3 fields
  dataSaverMode DataSaverMode @default(AUTO)
}

// Existing age/user fields stay authoritative:
// User.birthYear, User.ageTier, User.ageVerifiedAt
// Existing AuthSession rows power Privacy Lab session listing.
```

**Local vault (`local-vault.ts`):** bump `VYZU_BACKUP_VERSION` to `2`; `VaultSnapshot.version: 1 | 2`. Add optional section snapshots `sections: { home?, circles?, forums?, events?, hub? }` containing only sanitized, non-secret cache envelopes. Backup exports encrypted section snapshots plus existing profile/messages/notes/drafts/preferences. Restore accepts v1 and v2; rejects payloads whose owner ID conflicts with the signed-in account; never exports private keys, tokens, OTPs, or passphrases. Private Circles keys remain in the vault key store, not in `.vyzu` files (unless a future explicit “include circle keys” option is designed with its own warning).

### 11.4 Safety and age-tier rules

- Age Gate is the single source of truth for all section gates. Settings cannot turn off safety filtering, external-source zero-NSFW checks, or age limits. `UNDER_13` sees a simplified, read-only age/safety summary.
- Restricted-tier changes keep the 24-hour cooldown; the UI explains why and when retry is possible. Birth year is never returned after verification.
- Privacy Lab shows only safe metadata: key fingerprint, session device labels, last-seen times. Revoking the current session signs out immediately. E2EE private keys never leave the device.
- Data-Saver is a preference, not a security control; it never weakens moderation or skips server safety checks.

### 11.5 Offline and 4G Data-Saver behavior

- Preferences are stored in the encrypted vault; offline changes apply immediately and sync via `PATCH /v1/settings` on reconnect. `useDataSaver()` reads local state first, so toggling works offline.
- Settings section itself must remain light: no media, no blur, small fixed cards. `.vyzu` export/restore works offline (File/Blob locally); ownership checks requiring the active account run against cached identity and revalidate online.
- Backup progress shows encryption/decryption phases; large snapshots are processed off the UI thread where the platform supports Web Crypto streaming/chunking.

### 11.6 60fps Safari/mobile scroll checklist

- [ ] Settings is one `ScrollView` of small cards; no nested vertical lists except a bounded session list.
- [ ] Switches/segments update local state immediately; no full-screen spinner while saving.
- [ ] Backup buttons show inline progress and never freeze the scroll thread (encryption in async chunks/worker for large vaults).
- [ ] Theme/density changes apply without remounting the Settings scroll position.
- [ ] Accordion sections animate height only when toggled; no layout animation while scrolling.
- [ ] Long settings sheet (current modal) and dedicated section share one content component to avoid drift.

---

## 12. Shared implementation order

| Order | Deliverable | Why now |
| --- | --- | --- |
| 0 | **Section foundations:** registry/lazy imports, `useDataSaver`, vault section caches, shared `TrustBadge`, moderation-gate helpers, `Idempotency-Key` middleware | Every section depends on these; keep it one small PR |
| 1 | **Events** (full build — see §13) | Existing schema/routes; proves the dedicated-section pattern and extracts the first feature from Hub with lowest risk |
| 2 | **Circles** | Highest differentiation; reuses invite-token and reminder patterns from Events, plus vault/key primitives from Inbox identity |
| 3 | **Home** calm feed + curated topics + AI-slop filter | High-traffic surface; migrate after foundations and Events prove cache/saver behavior |
| 4 | **Hub** apps & agents + legacy Marketplace overflow | Removes Groups/Events from Hub UI; needs review/consent model before public launch |
| 5 | **Forums** | Heaviest moderation/external-adapter surface; build once external filtering/caching patterns are settled |
| 6 | **Settings** dedicated route + Privacy Lab + `.vyzu` v2 | Depends on Data-Saver and section caches existing; the modal remains usable until then |
| 7 | **Reels and Inbox hardening** | Already dedicated; fold into shared trust badges, data-saver, queue/idempotency, and scroll audits without blocking new sections |

**Parallel-safe work:** copy/visual polish for each stub, accessibility labels, and unit tests for pure services can proceed alongside the next section once its contracts in this document are fixed.

**Migration discipline:** ship additive Prisma migrations first, backfill data, dual-mount old `/v1/hub/*` routes, migrate the frontend, then remove aliases in a later release. PostgreSQL enum values that are added to existing enums should ship in their own migration before code references them. Never drop `Group`, `Event`, `Listing`, or their data in the same release that introduces the replacement route.

---

## 13. Build first: Events, in full detail

### 13.1 Why Events is the first full section

- **Existing foundation:** `Event`, `EventRsvp`, list/create/RSVP routes, and UI cards already exist; the work is extraction, hardening, and dedicated UX, not invention from zero.
- **Immediate structural win:** it removes the largest secondary feature from `HubScreen` and makes the More drawer's first “Coming next” real.
- **Lowest technical risk:** no external API, no E2EE key management, no federation. The hard parts are transactional capacity and reminders, both well-bounded.
- **Reusable patterns:** hashed invite tokens, reminder preferences, idempotent offline RSVP, and the dedicated-section shell are reused by Circles (meetups inside rooms), Forums (event links), and Settings (notifications). Building Events first de-risks those later sections.
- **Clear acceptance criteria:** create → invite → RSVP → waitlist → reminder → cancel can be tested end to end without third-party dependencies.

Home can be upgraded right after Events; it is the most visible screen and benefits from the shared cache/data-saver layer proven here. Forums should not go first because its external adapter and moderation surface carry the most unknowns.

### 13.2 Scope and definition of done

**In scope**

- Dedicated `EventsScreen` with Discover/Hosting/Going/Interested filters and a polished event card.
- Event detail with RSVP control, attendee count, reminder chips, share/invite sheet, calendar export.
- Create/Edit event form with timezone, online/place choice, visibility, optional capacity/waitlist.
- `/v1/events*` routes, `events.service.ts`, capacity/waitlist transaction, hashed invite tokens, reminder scheduling worker.
- `variant=saver`, vault cache of upcoming events/RSVP state, queued offline RSVP with replay.
- Compatibility `/v1/hub/events*` aliases; remove Events tab from Hub UI and route old “Host an event”/“I’m in” affordances to the new section.
- Tests for capacity, waitlist promotion, invite tokens, timezone/serialization, reminder scheduling, and data-saver DTO shaping.

**Out of scope for this build**

- Recurring events / RRULE, paid tickets, seat maps, group chat per event, live streaming, federated events, native push provider replacement (use existing notification infrastructure), exact-address encryption beyond API redaction.
- Marketplace or Forums work.

**Done when**

- A signed-in adult can create a public event, share a link, RSVP, see a reminder scheduled, and cancel RSVP; a second user can RSVP via link; capacity full puts the next `GOING` user on `WAITLISTED`; cancellation promotes them.
- A teen cannot host and never receives a private address; an under-13 account gets the Events blocked state.
- `/v1/hub/events*` behaves identically to `/v1/events*` during the compatibility window.
- Events appears as **Live** in More (not a seventh bottom-nav tab) and all “Coming next” copy for Events is gone.
- `npm test`, `npm run typecheck`, `npm run frontend:typecheck`, Prisma validation, and a web export pass; Safari 390px/320px manual scroll check passes.

### 13.3 Data and migration slice

1. Add `EventVisibility`, `EventStatus`, `ReminderChannel`, `EventRsvpStatus.WAITLISTED` in a dedicated enum migration.
2. Add fields to `Event` (`timezone`, `visibility`, `status`, `capacity`, `allowWaitlist`, `locationAddress`, `circleId`, `updatedAt`) and `EventRsvp` (`plusOnes`, `note`, `updatedAt`); add indexes.
3. Create `EventInvite` and `EventReminder` tables with the indexes from §8.4.
4. Backfill existing events: `visibility=PUBLIC`, `status=SCHEDULED`, `timezone="UTC"`, `capacity=NULL`, `allowWaitlist=true`. Backfill existing RSVPs unchanged; add `updatedAt=createdAt`.
5. Add back-relations on `User` and `Group`; no data rewrite for users/groups.
6. Deploy migration before backend code that selects new fields; keep old `/v1/hub/events` handlers delegating to the same service from the first release.

### 13.4 Backend slices

1. **`events.service.ts` (pure logic first):**
   - `normalizeEventWindow({ startsAt, endsAt, timezone })`, `isEventPubliclyVisible(event)`, `canViewEventAddress({ event, viewerId, rsvp })`.
   - `nextRsvpState({ current, requested, goingCount, capacity, allowWaitlist })` returning stored state or `EVENT_FULL`.
   - `promoteNextWaitlisted(tx, eventId, freedSeats)` selecting `WAITLISTED` ordered by `createdAt ASC, userId ASC` and promoting up to freed seats.
   - `reminderScheduleFor({ startsAt, minutesBefore, now })` returning `scheduledFor` or `null` when in the past.
   - Pure functions are unit-tested without Postgres.
2. **Transaction wrapper:** `upsertEventRsvp` uses `prisma.$transaction` with `SELECT id, capacity, status FROM "Event" WHERE id = $1 FOR UPDATE`; computes current `GOING + plusOnes`; writes RSVP; promotes waitlist on vacated seats; cancels/creates reminders for `GOING`/`INTERESTED`; returns the updated DTO. Use the same wrapper for `DELETE /rsvp`, `plusOnes` changes, and host capacity increases (promote in `createdAt` order).
3. **`events.routes.ts`:** implement §8.3, mount `apiRouter.use("/events", authenticate, eventsRouter)` (with `optionalAuthenticate` on detail/ICS/preview as required). Keep `hub.routes.ts` handlers as thin delegates for old paths.
4. **Invite service:** raw token = 32 random bytes base64url; store SHA-256 hex in `EventInvite.tokenHash`; constant-time lookup by hash; validate expiry/revocation/`usedCount < maxUses`; increment `usedCount` atomically on accept. Share URL is frontend-owned: `/e/<token>`.
5. **Reminder worker:** scheduled job (existing worker/queue infrastructure) scans due `EventReminder` rows (`scheduledFor <= now`, `sentAt IS NULL`, `cancelledAt IS NULL`, event `SCHEDULED`), respects user notification preferences, dedupes with a Redis lock + DB unique constraint, marks `sentAt`, creates `Notification` rows for in-app/push/email. Changing event time or canceling calls `rescheduleEventReminders` / `cancelEventReminders`.
6. **Moderation:** run title/description/link through the shared gate on create/update; validate cover ownership + READY status; reject blocked online URLs; on report, soft-hide event for reporter and create `Report`.
7. **DTO shaping:** `toEventCardDto(event, viewer)` omits `locationAddress` unless host or `GOING`; `toEventDetailDto` adds `myRsvp`, counts, `canHost`, `reminderOffsets`, trust metadata; `variant=saver` strips cover URLs and attendee avatars.

### 13.5 Frontend slices

1. **Section skeleton:** create `frontend/src/sections/events/EventsScreen.tsx` with header, segmented filters, search/date/location controls, `FlatList`, skeleton/empty/offline/error states. Use `GlassSurface`, `AppButton`, `colors`, `spacing`, `webVerticalScrollStyle`.
2. **Cards and format helpers:** `EventCard.tsx`, `formatEventTime.ts` with memoized `Intl.DateTimeFormat`, explicit timezone label when it differs from device timezone, date badge, RSVP pill, capacity/waitlist copy. Keep `HubScreen` event card code removed only after new section is live.
3. **Detail and RSVP:** `EventDetailSheet/Screen`, segmented RSVP control, optimistic state with rollback on error, blocked state for age tier, organizer actions. Attendee count uses server DTO; no client-side capacity guessing.
4. **Create/Edit:** one form component reused for create and edit; date/time inputs validated client-side but enforced server-side; online vs in-person toggle; capacity toggle reveals `capacity` and `allowWaitlist`; visibility selector (`Public`, `Invite only`, `Circle` when circle integration exists).
5. **Reminders and sharing:** reminder chips for 1 day / 1 hour × push/email/in-app (use `PUT /reminders`), share button calls `POST /invites` for invite-only or uses public link, copies `/e/<token>` URL, uses native `Share` where available, and `calendar.ics`.
6. **Navigation and Hub cleanup:** change `MORE_SECTIONS` Events entry to `live`; add its real component to the shell's More section renderer (or registry). Remove Events from `HubScreen` tabs and replace old event buttons with navigation to Events. Do not add a seventh bottom-nav item.
7. **Offline/saver:** use `useDataSaver()` to add `variant=saver`; cache upcoming first page + my RSVP/reminder state in vault; queue RSVP mutations with `clientId`/`Idempotency-Key`; replay on reconnect and replace optimistic state with server result. Add `Offline · saved` and `RSVP saved · will sync` copy.
8. **Route file:** add `frontend/app/e/[token].tsx` for public invite landing; it calls `POST /v1/events/invites/preview`, shows the event card, and routes signed-out users through auth before `POST /v1/events/invites/accept`.

### 13.6 Tests and verification

**Unit tests (`backend/test/events.test.ts`)**

- `nextRsvpState`: unlimited capacity; exact capacity; `GOING` when full → `WAITLISTED`; `allowWaitlist=false` → `EVENT_FULL`; `INTERESTED` never consumes capacity; `plusOnes` counted; switching `GOING → INTERESTED` frees a seat.
- Waitlist promotion order: two waitlisted users, two seats freed → both promoted in `createdAt` order; one seat freed → only first promoted.
- Invite token: hash stored, raw token not persisted, expired/revoked/max-used token rejected, use count increments atomically.
- Reminder schedule: 24h and 1h offsets before start; past offset returns `null`; reschedule on start change; cancel on event cancel or RSVP `NOT_GOING`.
- Visibility/address redaction: anonymous/public viewer never sees address; `GOING` viewer does; `INVITE_ONLY` without token → 404-shaped error; `CIRCLE` non-member → 404.
- Age rules: `UNDER_13` blocked; `TEEN_13_17` cannot host; `UNVERIFIED` cannot RSVP/host; adult can host.

**Integration/manual**

- Create event → detail → RSVP as second account → counts update → full capacity → waitlist → cancel → promotion and notification.
- Compatibility check: old `/v1/hub/events` list/create/rsvp returns same data as `/v1/events`.
- Offline: enable network throttling, RSVP, verify `Waiting to sync`, reconnect, confirm single RSVP row and no duplicate notifications.
- Export/import `.vyzu` round-trip with event cache present (v2 backup accepts on restore; v1 backup still restores).
- Safari Responsive Mode at 390px and 320px: scroll Discover list, open detail, toggle RSVP, open reminder/invite sheets; no overflow behind the More button or bottom nav.

**Commands**

```bash
npm test
npm run typecheck
npm run frontend:typecheck
npm run db:validate
npm run frontend:export:web
```

### 13.7 Follow-ups unlocked after Events

- **Circles:** reuse hashed invite token service and reminder scheduling for circle meetups; `Event.circleId` already supports `CIRCLE` visibility.
- **Forums:** link event threads to event detail cards and RSVP counts once Events DTOs are stable.
- **Settings:** reminder channels reuse the notification channel preferences added to `UserSettings`.
- **Hub cleanup:** after Events ships, remove the Events tab from Hub UI; Groups remains until Circles ships; Marketplace stays clearly marked legacy until a product decision is made.
