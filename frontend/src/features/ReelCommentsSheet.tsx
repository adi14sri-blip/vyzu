import { ActivityIndicator, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { AppButton, Avatar, GlassSurface } from "../components/Primitives";
import type { ReelComment, ReelItem } from "../services/api";
import { colors } from "../theme/tokens";

const AVATAR_PALETTES: ReadonlyArray<readonly [string, string]> = [
  ["#EC4899", "#8B5CF6"],
  ["#06B6D4", "#2563EB"],
  ["#F97316", "#E11D48"],
  ["#10B981", "#0891B2"],
  ["#7C3AED", "#06B6D4"]
];

export function paletteFor(id: string): readonly [string, string] {
  let hash = 0;
  for (let position = 0; position < id.length; position += 1) {
    hash = (hash * 33 + id.charCodeAt(position)) >>> 0;
  }
  return AVATAR_PALETTES[hash % AVATAR_PALETTES.length]!;
}

export function relativeTime(iso: string) {
  const seconds = Math.max(1, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return "now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return `${Math.floor(days / 7)}w`;
}

export function ReelCommentsSheet({
  visible,
  reel,
  comments,
  loading,
  draft,
  busy,
  onChangeDraft,
  onSend,
  onClose
}: {
  visible: boolean;
  reel: ReelItem | null;
  comments: ReelComment[];
  loading: boolean;
  draft: string;
  busy: boolean;
  onChangeDraft: (value: string) => void;
  onSend: () => void;
  onClose: () => void;
}) {
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={styles.overlay}>
        <Pressable onPress={onClose} style={StyleSheet.absoluteFill} accessibilityLabel="Dismiss comments" />
        <GlassSurface intensity={40} style={styles.sheet}>
          <View style={styles.handle} />
          <View style={styles.heading}>
            <View style={{ flex: 1 }}>
              <Text style={styles.title}>{reel?.comments ?? 0} comments</Text>
              <Text numberOfLines={1} style={styles.subtitle}>@{reel?.author.username ?? "creator"} · {reel?.caption || "Reel"}</Text>
            </View>
            <Pressable accessibilityRole="button" accessibilityLabel="Close comments" onPress={onClose} style={styles.closeButton}>
              <Ionicons name="close" size={18} color={colors.textMuted} />
            </Pressable>
          </View>
          <ScrollView style={styles.list} contentContainerStyle={styles.listContent} keyboardShouldPersistTaps="handled">
            {loading ? <ActivityIndicator color={colors.violetLight} style={{ paddingVertical: 28 }} /> : null}
            {!loading && comments.length === 0 ? (
              <View style={styles.empty}>
                <Ionicons name="chatbubble-ellipses-outline" size={26} color={colors.textQuiet} />
                <Text style={styles.emptyTitle}>No comments yet</Text>
                <Text style={styles.emptyCopy}>Be the first to leave a kind word.</Text>
              </View>
            ) : null}
            {comments.map((comment) => {
              const palette = paletteFor(comment.author.id);
              return (
                <View key={comment.id} style={styles.commentRow}>
                  <Avatar initials={comment.author.displayName.slice(0, 1).toUpperCase()} colors={palette} size={32} />
                  <View style={styles.commentBody}>
                    <View style={styles.commentMeta}>
                      <Text style={styles.commentAuthor}>@{comment.author.username}</Text>
                      <Text style={styles.commentTime}>{relativeTime(comment.createdAt)}</Text>
                    </View>
                    <Text style={styles.commentText}>{comment.body}</Text>
                  </View>
                </View>
              );
            })}
          </ScrollView>
          <View style={styles.composer}>
            <TextInput
              value={draft}
              onChangeText={onChangeDraft}
              placeholder="Add a comment…"
              placeholderTextColor={colors.textQuiet}
              style={styles.input}
              maxLength={500}
              multiline
              accessibilityLabel="Comment text"
            />
            <AppButton
              title=""
              accessibilityLabel="Send comment"
              onPress={onSend}
              disabled={!draft.trim() || busy}
              loading={busy}
              icon={<Ionicons name="arrow-up" size={17} color="#FFFFFF" />}
              style={styles.send}
            />
          </View>
        </GlassSurface>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, backgroundColor: "rgba(0,0,0,0.72)", justifyContent: "flex-end", alignItems: "center" },
  sheet: { width: "100%", maxWidth: 620, height: "74%", backgroundColor: "rgba(17,17,22,0.9)", borderTopLeftRadius: 27, borderTopRightRadius: 27, paddingHorizontal: 18, paddingBottom: 18 },
  handle: { width: 38, height: 4, borderRadius: 3, backgroundColor: "#484852", alignSelf: "center", marginTop: 9, marginBottom: 13 },
  heading: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 },
  title: { color: colors.text, fontSize: 16, fontWeight: "800" },
  subtitle: { color: colors.textMuted, fontSize: 10, marginTop: 3 },
  closeButton: { width: 33, height: 33, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: colors.surfaceElevated },
  list: { flex: 1, marginTop: 12 },
  listContent: { gap: 14, paddingBottom: 14 },
  empty: { alignItems: "center", gap: 6, paddingVertical: 46 },
  emptyTitle: { color: colors.text, fontSize: 13, fontWeight: "700" },
  emptyCopy: { color: colors.textMuted, fontSize: 11 },
  commentRow: { flexDirection: "row", gap: 10, alignItems: "flex-start" },
  commentBody: { flex: 1, backgroundColor: "rgba(255,255,255,0.05)", borderRadius: 14, paddingHorizontal: 12, paddingVertical: 9 },
  commentMeta: { flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 3 },
  commentAuthor: { color: colors.text, fontSize: 11, fontWeight: "700" },
  commentTime: { color: colors.textQuiet, fontSize: 9 },
  commentText: { color: colors.text, fontSize: 12, lineHeight: 18 },
  composer: { flexDirection: "row", alignItems: "center", gap: 9, paddingTop: 12, borderTopWidth: 1, borderColor: colors.border },
  input: { flex: 1, minHeight: 42, maxHeight: 92, borderRadius: 14, backgroundColor: colors.surface, color: colors.text, paddingHorizontal: 12, paddingVertical: 10, fontSize: 12 },
  send: { width: 46, paddingHorizontal: 0 }
});
