import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { AppButton, Avatar, GlassSurface } from "../components/Primitives";
import {
  createExternalComment,
  fetchBlueskyThread,
  fetchExternalComments,
  fetchPeerTubeComments,
  type ExternalCommentItem,
  type VyzuExternalComment
} from "../services/api";
import { colors } from "../theme/tokens";

const AVATAR_PALETTES: ReadonlyArray<readonly [string, string]> = [
  ["#EC4899", "#8B5CF6"],
  ["#06B6D4", "#2563EB"],
  ["#F97316", "#E11D48"],
  ["#10B981", "#0891B2"],
  ["#7C3AED", "#06B6D4"]
];

function paletteFor(id: string): readonly [string, string] {
  let hash = 0;
  for (let position = 0; position < id.length; position += 1) {
    hash = (hash * 33 + id.charCodeAt(position)) >>> 0;
  }
  return AVATAR_PALETTES[hash % AVATAR_PALETTES.length]!;
}

function relativeTime(iso: string): string {
  const stamp = Date.parse(iso);
  if (!Number.isFinite(stamp)) return "";
  const seconds = Math.max(1, Math.floor((Date.now() - stamp) / 1000));
  if (seconds < 60) return "now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return `${Math.floor(days / 7)}w`;
}

export type ExternalSheetSource = "peertube" | "bluesky";

export type ExternalOriginTarget =
  | { kind: "peertube"; instance: string; videoId: string }
  | { kind: "bluesky"; uri: string };

export interface ExternalCommentsSheetProps {
  visible: boolean;
  onClose: () => void;
  source: ExternalSheetSource;
  /** Feed item identity, e.g. `peertube:framatube.org:vid-123` or `bluesky:did:plc:...:rkey`. */
  externalId: string;
  origin: ExternalOriginTarget;
  title?: string;
  authenticated: boolean;
  onSignIn: () => void;
  /** Called whenever comment counts change; `vyzu` counts only Vyzu community replies. */
  onCountChange?: (counts: { total: number; vyzu: number }) => void;
}

type MergedComment =
  | { origin: "vyzu"; item: VyzuExternalComment }
  | { origin: "origin"; item: ExternalCommentItem };

const originLabelFor = (source: ExternalSheetSource): string => (source === "peertube" ? "PeerTube" : "Bluesky");

const CommentRow = memo(function CommentRow({
  entry,
  source,
  replyAuthor,
  canReply,
  onReply
}: {
  entry: MergedComment;
  source: ExternalSheetSource;
  replyAuthor: string | null;
  canReply: boolean;
  onReply: (id: string) => void;
}) {
  const { item, origin } = entry;
  const palette = paletteFor(item.author.id || item.author.username);
  const isVyzu = origin === "vyzu";
  return (
    <View style={styles.commentRow}>
      <Avatar
        initials={(item.author.displayName || item.author.username).slice(0, 1).toUpperCase()}
        colors={palette}
        size={32}
      />
      <View style={styles.commentBody}>
        <View style={styles.commentMeta}>
          <Text numberOfLines={1} style={styles.commentAuthor}>
            {item.author.displayName}
          </Text>
          <Text numberOfLines={1} style={styles.commentHandle}>
            @{item.author.username}
          </Text>
          <View style={[styles.badge, isVyzu ? styles.badgeVyzu : styles.badgeOrigin]}>
            <Text style={[styles.badgeText, isVyzu ? styles.badgeTextVyzu : styles.badgeTextOrigin]}>
              {isVyzu ? "Vyzu community" : `From ${originLabelFor(source)}`}
            </Text>
          </View>
          <Text style={styles.commentTime}>{relativeTime(item.createdAt)}</Text>
        </View>
        {replyAuthor ? (
          <Text numberOfLines={1} style={styles.replyContext}>Replying to {replyAuthor}</Text>
        ) : null}
        <Text style={styles.commentText}>{item.body}</Text>
        {isVyzu && canReply ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Reply to ${item.author.displayName}`}
            onPress={() => onReply(item.id)}
            hitSlop={6}
            style={styles.replyButton}
          >
            <Ionicons name="arrow-undo-outline" size={12} color={colors.violetLight} />
            <Text style={styles.replyButtonText}>Reply</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
});

function originNotice(reason: string | undefined): string | null {
  if (reason === "UNDER_13_RESTRICTED") return "External comments aren’t available for this account age group.";
  if (reason === "UNSAFE_SOURCE") return "External comments are hidden because this source didn’t pass Vyzu’s safety checks.";
  if (reason === "UNAVAILABLE") return "We couldn’t reach the source for comments right now. Vyzu replies are still available.";
  return null;
}

function ExternalCommentsSheetBase({
  visible,
  onClose,
  source,
  externalId,
  origin,
  title,
  authenticated,
  onSignIn,
  onCountChange
}: ExternalCommentsSheetProps) {
  const [originItems, setOriginItems] = useState<ExternalCommentItem[]>([]);
  const [originReason, setOriginReason] = useState<string | undefined>(undefined);
  const [originLoading, setOriginLoading] = useState(false);
  const [vyzuItems, setVzuItems] = useState<VyzuExternalComment[]>([]);
  const [vyzuLoading, setVzuLoading] = useState(false);
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [replyTo, setReplyTo] = useState<{ id: string; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);

  const sessionKey = `${source}:${externalId}:${visible ? "open" : "closed"}`;

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    setOriginItems([]);
    setVzuItems([]);
    setOriginReason(undefined);
    setError(null);
    setReplyTo(null);
    setDraft("");
    setOriginLoading(true);
    setVzuLoading(true);

    const originRequest = origin.kind === "peertube"
      ? fetchPeerTubeComments(origin.instance, origin.videoId)
      : fetchBlueskyThread(origin.uri);

    void originRequest
      .then((result) => {
        if (cancelled) return;
        setOriginItems(result.items);
        setOriginReason(result.reason);
      })
      .catch(() => {
        if (cancelled) return;
        setOriginItems([]);
        setOriginReason("UNAVAILABLE");
      })
      .finally(() => {
        if (!cancelled) setOriginLoading(false);
      });

    void fetchExternalComments(source, externalId)
      .then((result) => {
        if (cancelled) return;
        setVzuItems(result.items);
      })
      .catch(() => {
        if (cancelled) return;
        setVzuItems([]);
      })
      .finally(() => {
        if (!cancelled) {
          setVzuLoading(false);
          setLoadedFor(sessionKey);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [visible, source, externalId, origin, sessionKey]);

  const merged = useMemo<MergedComment[]>(() => {
    const vyzu: MergedComment[] = vyzuItems.map((item) => ({ origin: "vyzu", item }));
    const external: MergedComment[] = originItems.map((item) => ({ origin: "origin", item }));
    return [...vyzu, ...external];
  }, [vyzuItems, originItems]);

  const authorById = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of vyzuItems) map.set(item.id, item.author.displayName || `@${item.author.username}`);
    return map;
  }, [vyzuItems]);

  const total = vyzuItems.length + originItems.length;
  const vyzuCount = vyzuItems.length;

  useEffect(() => {
    if (visible && loadedFor === sessionKey) onCountChange?.({ total, vyzu: vyzuCount });
  }, [visible, loadedFor, sessionKey, total, vyzuCount, onCountChange]);

  const handleReply = useCallback((id: string) => {
    setReplyTo((current) => {
      if (current?.id === id) return null;
      return { id, name: authorById.get(id) ?? "a Vyzu member" };
    });
  }, [authorById]);

  const send = useCallback(async () => {
    const body = draft.trim();
    if (!body || busy) return;
    if (!authenticated) {
      onSignIn();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await createExternalComment(source, externalId, body, replyTo?.id ?? null);
      setVzuItems((current) => [result.comment, ...current.filter((item) => item.id !== result.comment.id)]);
      setDraft("");
      setReplyTo(null);
      scrollRef.current?.scrollTo?.({ y: 0, animated: true });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not post your comment.");
    } finally {
      setBusy(false);
    }
  }, [authenticated, busy, draft, externalId, onSignIn, replyTo, source]);

  const loading = originLoading || vyzuLoading;
  const notice = originNotice(originReason);
  const sourceName = originLabelFor(source);

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={styles.overlay}>
        <Pressable onPress={onClose} style={StyleSheet.absoluteFill} accessibilityLabel="Dismiss comments" />
        <GlassSurface intensity={40} style={styles.sheet}>
          <View style={styles.handle} />
          <View style={styles.heading}>
            <View style={{ flex: 1 }}>
              <Text style={styles.title}>{total} {total === 1 ? "comment" : "comments"}</Text>
              <Text numberOfLines={1} style={styles.subtitle}>{title ?? `Comments on this ${sourceName} post`}</Text>
            </View>
            <Pressable accessibilityRole="button" accessibilityLabel="Close comments" onPress={onClose} style={styles.closeButton}>
              <Ionicons name="close" size={18} color={colors.textMuted} />
            </Pressable>
          </View>
          <ScrollView
            ref={scrollRef}
            style={styles.list}
            contentContainerStyle={styles.listContent}
            keyboardShouldPersistTaps="handled"
          >
            {loading && merged.length === 0 ? (
              <ActivityIndicator color={colors.violetLight} style={{ paddingVertical: 28 }} />
            ) : null}
            {!loading && merged.length === 0 ? (
              <View style={styles.empty}>
                <Ionicons name="chatbubble-ellipses-outline" size={26} color={colors.textQuiet} />
                <Text style={styles.emptyTitle}>No comments yet</Text>
                <Text style={styles.emptyCopy}>
                  {authenticated ? "Start the conversation with a Vyzu community reply." : "Sign in to leave the first Vyzu community reply."}
                </Text>
              </View>
            ) : null}
            {merged.map((entry) => (
              <CommentRow
                key={`${entry.origin}:${entry.item.id}`}
                entry={entry}
                source={source}
                replyAuthor={entry.origin === "vyzu" && entry.item.parentId ? authorById.get(entry.item.parentId) ?? "a Vyzu member" : null}
                canReply={authenticated}
                onReply={handleReply}
              />
            ))}
            {notice && !originLoading ? (
              <View style={styles.notice}>
                <Ionicons name="information-circle-outline" size={15} color={colors.textMuted} />
                <Text style={styles.noticeText}>{notice}</Text>
              </View>
            ) : null}
            {vyzuItems.length > 0 && originItems.length > 0 ? (
              <Text style={styles.sectionCaption}>Vyzu community replies appear first · {sourceName} comments follow their source</Text>
            ) : null}
          </ScrollView>
          {error ? <Text style={styles.error}>{error}</Text> : null}
          {replyTo ? (
            <View style={styles.replyBanner}>
              <Ionicons name="arrow-undo-outline" size={13} color={colors.violetLight} />
              <Text numberOfLines={1} style={styles.replyBannerText}>Replying to {replyTo.name}</Text>
              <Pressable accessibilityRole="button" accessibilityLabel="Cancel reply" onPress={() => setReplyTo(null)} hitSlop={8}>
                <Ionicons name="close" size={14} color={colors.textMuted} />
              </Pressable>
            </View>
          ) : null}
          {authenticated ? (
            <View style={styles.composer}>
              <TextInput
                value={draft}
                onChangeText={setDraft}
                placeholder="Add a Vyzu community comment…"
                placeholderTextColor={colors.textQuiet}
                style={styles.input}
                maxLength={1000}
                multiline
                accessibilityLabel="Comment text"
              />
              <AppButton
                title=""
                accessibilityLabel="Send comment"
                onPress={() => { void send(); }}
                disabled={!draft.trim() || busy}
                loading={busy}
                icon={<Ionicons name="arrow-up" size={17} color="#FFFFFF" />}
                style={styles.send}
              />
            </View>
          ) : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Sign in to comment"
              onPress={onSignIn}
              style={styles.signInPrompt}
            >
              <Ionicons name="lock-closed-outline" size={15} color={colors.violetLight} />
              <Text style={styles.signInPromptText}>Sign in to like, comment, and save</Text>
              <Text style={styles.signInPromptAction}>Sign In</Text>
            </Pressable>
          )}
        </GlassSurface>
      </KeyboardAvoidingView>
    </Modal>
  );
}

/** Memoized, lazy-loadable comment drawer for external items. */
export const ExternalCommentsSheet = memo(ExternalCommentsSheetBase);
export default ExternalCommentsSheet;

const styles = StyleSheet.create({
  overlay: { flex: 1, backgroundColor: "rgba(0,0,0,0.72)", justifyContent: "flex-end", alignItems: "center" },
  sheet: { width: "100%", maxWidth: 620, height: "78%", backgroundColor: "rgba(17,17,22,0.94)", borderTopLeftRadius: 27, borderTopRightRadius: 27, paddingHorizontal: 18, paddingBottom: 18 },
  handle: { width: 38, height: 4, borderRadius: 3, backgroundColor: "#484852", alignSelf: "center", marginTop: 9, marginBottom: 13 },
  heading: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 },
  title: { color: colors.text, fontSize: 16, fontWeight: "800" },
  subtitle: { color: colors.textMuted, fontSize: 10, marginTop: 3 },
  closeButton: { width: 33, height: 33, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: colors.surfaceElevated },
  list: { flex: 1, marginTop: 12 },
  listContent: { gap: 14, paddingBottom: 14 },
  empty: { alignItems: "center", gap: 6, paddingVertical: 46, paddingHorizontal: 20 },
  emptyTitle: { color: colors.text, fontSize: 13, fontWeight: "700" },
  emptyCopy: { color: colors.textMuted, fontSize: 11, textAlign: "center", lineHeight: 16 },
  commentRow: { flexDirection: "row", gap: 10, alignItems: "flex-start" },
  commentBody: { flex: 1, backgroundColor: "rgba(255,255,255,0.05)", borderRadius: 14, paddingHorizontal: 12, paddingVertical: 9 },
  commentMeta: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, marginBottom: 3 },
  commentAuthor: { color: colors.text, fontSize: 11, fontWeight: "700", maxWidth: 150 },
  commentHandle: { color: colors.textMuted, fontSize: 9, maxWidth: 120 },
  badge: { borderRadius: 99, paddingHorizontal: 6, paddingVertical: 2, borderWidth: 1 },
  badgeVyzu: { backgroundColor: "rgba(124,58,237,0.2)", borderColor: "rgba(167,139,250,0.4)" },
  badgeOrigin: { backgroundColor: "rgba(255,255,255,0.06)", borderColor: "rgba(255,255,255,0.12)" },
  badgeText: { fontSize: 7, fontWeight: "800", letterSpacing: 0.3 },
  badgeTextVyzu: { color: colors.violetLight },
  badgeTextOrigin: { color: colors.textMuted },
  commentTime: { color: colors.textQuiet, fontSize: 9 },
  replyContext: { color: colors.violetLight, fontSize: 9, marginBottom: 3 },
  commentText: { color: colors.text, fontSize: 12, lineHeight: 18 },
  replyButton: { flexDirection: "row", alignItems: "center", gap: 4, alignSelf: "flex-start", marginTop: 7 },
  replyButtonText: { color: colors.violetLight, fontSize: 10, fontWeight: "700" },
  notice: { flexDirection: "row", alignItems: "flex-start", gap: 7, backgroundColor: "rgba(255,255,255,0.04)", borderRadius: 12, padding: 10 },
  noticeText: { flex: 1, color: colors.textMuted, fontSize: 10, lineHeight: 15 },
  sectionCaption: { color: colors.textQuiet, fontSize: 9, textAlign: "center", paddingVertical: 4 },
  error: { color: colors.rose, fontSize: 11, marginBottom: 6 },
  replyBanner: { flexDirection: "row", alignItems: "center", gap: 7, paddingVertical: 8, paddingHorizontal: 2 },
  replyBannerText: { flex: 1, color: colors.violetLight, fontSize: 11, fontWeight: "600" },
  composer: { flexDirection: "row", alignItems: "center", gap: 9, paddingTop: 12, borderTopWidth: 1, borderColor: colors.border },
  input: { flex: 1, minHeight: 42, maxHeight: 92, borderRadius: 14, backgroundColor: colors.surface, color: colors.text, paddingHorizontal: 12, paddingVertical: 10, fontSize: 12 },
  send: { width: 46, paddingHorizontal: 0 },
  signInPrompt: { flexDirection: "row", alignItems: "center", gap: 8, paddingTop: 12, paddingBottom: 2, borderTopWidth: 1, borderColor: colors.border },
  signInPromptText: { flex: 1, color: colors.textMuted, fontSize: 11 },
  signInPromptAction: { color: colors.violetLight, fontSize: 12, fontWeight: "800" }
});
