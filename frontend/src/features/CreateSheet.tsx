import { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import * as ImagePicker from "expo-image-picker";
import { LinearGradient } from "expo-linear-gradient";
import { AppButton, GlassSurface, Pill } from "../components/Primitives";
import { createPost, searchMentionCandidates, uploadPostImage, uploadPostVideo, type FeedPost, type MentionCandidate } from "../services/api";
import { colors, radius, spacing } from "../theme/tokens";

type CreateMode = "Post" | "Reel" | "Story" | "Live" | "Group post" | "Marketplace";

const modes: Array<{ name: CreateMode; icon: "images-outline" | "play-circle-outline" | "radio-outline" | "videocam-outline" | "people-outline" | "storefront-outline" }> = [
  { name: "Post", icon: "images-outline" },
  { name: "Reel", icon: "play-circle-outline" },
  { name: "Story", icon: "radio-outline" },
  { name: "Live", icon: "videocam-outline" },
  { name: "Group post", icon: "people-outline" },
  { name: "Marketplace", icon: "storefront-outline" }
];

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function captionHasMention(caption: string, username: string) {
  return new RegExp(`(^|\\s)@${escapeRegExp(username)}(?=$|\\s|[.,!?])`, "i").test(caption);
}

export function CreateSheet({
  visible,
  authenticated,
  onClose,
  onNotice,
  onPublished,
  onSignIn,
  initialMode = "Post",
  reelCount = 0
}: {
  visible: boolean;
  authenticated: boolean;
  onClose: () => void;
  onNotice: (message: string) => void;
  onPublished: (post: FeedPost) => void;
  onSignIn: () => void;
  initialMode?: CreateMode;
  reelCount?: number;
}) {
  const [mode, setMode] = useState<CreateMode>("Post");
  const [caption, setCaption] = useState("");
  const [image, setImage] = useState<ImagePicker.ImagePickerAsset | null>(null);
  const [video, setVideo] = useState<ImagePicker.ImagePickerAsset | null>(null);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionSuggestions, setMentionSuggestions] = useState<MentionCandidate[]>([]);
  const [taggedPeople, setTaggedPeople] = useState<MentionCandidate[]>([]);
  const [audience, setAudience] = useState<"PUBLIC" | "FOLLOWERS">("PUBLIC");
  const [aiGenerated, setAiGenerated] = useState(false);
  const [busy, setBusy] = useState(false);
  const [publishStatus, setPublishStatus] = useState("");
  const [editorTool, setEditorTool] = useState("");
  const { width, height } = useWindowDimensions();
  const compact = width < 360;

  useEffect(() => {
    if (visible) setMode(initialMode);
  }, [initialMode, visible]);

  useEffect(() => {
    if (!mentionQuery) {
      setMentionSuggestions([]);
      return;
    }
    let active = true;
    const timer = setTimeout(() => {
      void searchMentionCandidates(mentionQuery)
        .then(({ items }) => { if (active) setMentionSuggestions(items); })
        .catch((error: unknown) => {
          if (active) onNotice(error instanceof Error ? error.message : "Could not find accounts to tag.");
        });
    }, 180);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [mentionQuery, onNotice]);

  const updateCaption = (value: string) => {
    setCaption(value);
    const activeMention = /(?:^|\s)@([a-zA-Z0-9._]*)$/.exec(value);
    setMentionQuery(activeMention?.[1] ?? null);
    setTaggedPeople((current) => current.filter((person) => captionHasMention(value, person.username)));
  };

  const addMention = (person: MentionCandidate) => {
    const activeMention = /(?:^|\s)@[a-zA-Z0-9._]*$/.exec(caption);
    const prefix = activeMention ? caption.slice(0, -activeMention[0].length) : caption;
    setCaption(`${prefix}${prefix && !prefix.endsWith(" ") ? " " : ""}@${person.username} `);
    setTaggedPeople((current) => current.some((tagged) => tagged.id === person.id) ? current : [...current, person]);
    setMentionQuery(null);
    setMentionSuggestions([]);
  };

  const chooseImage = async () => {
    try {
      const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!permission.granted && !permission.accessPrivileges) {
        onNotice("Allow photo access to choose an image for your post.");
        return;
      }
      const selection = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ["images"],
        allowsEditing: true,
        quality: 0.9,
        exif: false
      });
      if (!selection.canceled) setImage(selection.assets[0] ?? null);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "Could not open your photo library.");
    }
  };

  const chooseVideo = async () => {
    try {
      const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!permission.granted && !permission.accessPrivileges) {
        onNotice("Allow video access to choose a clip for your Reel.");
        return;
      }
      const selection = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ["videos"],
        quality: 1,
        exif: false
      });
      if (!selection.canceled) setVideo(selection.assets[0] ?? null);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "Could not open your video library.");
    }
  };

  const publish = async () => {
    if (!authenticated) {
      onClose();
      onSignIn();
      return;
    }
    if (mode === "Reel") {
      if (reelCount >= 2) {
        onNotice("You’ve reached the limit of two Reels.");
        return;
      }
      if (!video) {
        onNotice("Choose a video before publishing your Reel.");
        return;
      }
      setBusy(true);
      setPublishStatus("Preparing your Reel…");
      try {
        const mediaAssetId = await uploadPostVideo({
          uri: video.uri,
          mimeType: video.mimeType ?? "video/mp4",
          ...(video.fileSize !== null ? { fileSize: video.fileSize } : {})
        }, setPublishStatus);
        const result = await createPost({
          kind: "VIDEO",
          caption: caption.trim(),
          audience,
          mediaAssetIds: [mediaAssetId],
          mentionUsernames: taggedPeople.map((person) => person.username),
          isAiGenerated: aiGenerated
        });
        onPublished(result.post);
        setCaption("");
        setVideo(null);
        setTaggedPeople([]);
        setAiGenerated(false);
        setEditorTool("");
        onClose();
        onNotice("Your Reel is live ✨");
      } catch (error) {
        onNotice(error instanceof Error ? error.message : "Your Reel could not be published.");
      } finally {
        setBusy(false);
        setPublishStatus("");
      }
      return;
    }
    if (mode !== "Post") {
      onNotice(`${mode} publishing is on the creator studio roadmap; you can publish photo and text posts now.`);
      return;
    }
    if (!caption.trim() && !image) {
      onNotice("Add a thought or choose a photo before sharing.");
      return;
    }
    setBusy(true);
    setPublishStatus("Sharing your post…");
    try {
      const mediaAssetIds = image ? [await uploadPostImage({
        uri: image.uri,
        mimeType: image.mimeType ?? "image/jpeg",
        ...(image.fileSize !== null ? { fileSize: image.fileSize } : {})
      }, setPublishStatus)] : [];
      const result = await createPost({
        kind: image ? "PHOTO" : "TEXT",
        caption: caption.trim(),
        audience,
        ...(mediaAssetIds.length ? { mediaAssetIds } : {}),
        mentionUsernames: taggedPeople.map((person) => person.username),
        isAiGenerated: aiGenerated
      });
      onPublished(result.post);
      setCaption("");
      setImage(null);
      setVideo(null);
      setTaggedPeople([]);
      setAiGenerated(false);
      setEditorTool("");
      onClose();
      onNotice("Shared with your people ✨");
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "Your post could not be published.");
    } finally {
      setBusy(false);
      setPublishStatus("");
    }
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <View style={styles.overlay}>
        <Pressable onPress={onClose} style={StyleSheet.absoluteFill} accessibilityLabel="Dismiss create studio" />
        <GlassSurface intensity={34} style={StyleSheet.flatten([styles.sheet, { maxHeight: Math.min(height * 0.91, 840), width: Math.min(width, 640) }])}>
          <View style={styles.handle} />
          <View style={styles.header}><View><Text style={styles.overline}>YOUR NEXT LITTLE BIG THING</Text><Text style={styles.title}>Create something</Text></View><Pressable accessibilityRole="button" accessibilityLabel="Close create studio" onPress={onClose} style={styles.close}><Ionicons name="close" size={19} color={colors.textMuted} /></Pressable></View>
          <ScrollView showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.modeRail}>
              {modes.map((item) => <Pressable key={item.name} onPress={() => { setMode(item.name); setImage(null); setVideo(null); }} style={[styles.modeCard, mode === item.name && styles.modeActive]}><Ionicons name={item.icon} size={19} color={mode === item.name ? colors.violetLight : colors.textMuted} /><Text style={[styles.modeName, mode === item.name && { color: colors.text }]}>{item.name}</Text></Pressable>)}
            </ScrollView>
            <View style={styles.composeCard}>
              <View style={[styles.composeTop, compact && styles.composeTopCompact]}><View style={styles.composeAvatar}><Text style={styles.avatarInitial}>Y</Text></View><View style={[styles.composeIdentity, compact && styles.composeIdentityCompact]}><Text numberOfLines={1} style={styles.composeName}>Your story, your way</Text><Text numberOfLines={1} style={styles.composeHint}>A little something for your circle</Text></View><Pressable onPress={() => setAudience((value) => value === "PUBLIC" ? "FOLLOWERS" : "PUBLIC")} style={[styles.audience, compact && styles.audienceCompact]}><Ionicons name={audience === "PUBLIC" ? "earth-outline" : "people-outline"} size={12} color={colors.textMuted} /><Text style={styles.audienceText}>{audience === "PUBLIC" ? "Everyone" : "Followers"}</Text><Ionicons name="chevron-down" size={11} color={colors.textQuiet} /></Pressable></View>
              <TextInput
                value={caption}
                onChangeText={updateCaption}
                placeholder={mode === "Post" ? "What would you like to share?" : `Add a little context to your ${mode.toLowerCase()}…`}
                placeholderTextColor={colors.textQuiet}
                style={styles.captionInput}
                multiline
                maxLength={5000}
                textAlignVertical="top"
              />
              {mentionSuggestions.length ? (
                <View style={styles.mentionSuggestions}>
                  {mentionSuggestions.map((person) => (
                    <Pressable key={person.id} onPress={() => addMention(person)} style={styles.mentionSuggestion}>
                      <View style={styles.mentionAvatar}><Text style={styles.mentionAvatarText}>{person.displayName.slice(0, 1).toUpperCase()}</Text></View>
                      <View style={{ flex: 1 }}><Text style={styles.mentionName}>{person.displayName}</Text><Text style={styles.mentionHandle}>@{person.username}</Text></View>
                      {person.isVerified ? <Ionicons name="checkmark-circle" size={15} color={colors.cyan} /> : null}
                    </Pressable>
                  ))}
                </View>
              ) : null}
              {taggedPeople.length ? (
                <View style={styles.taggedPeople}>
                  <Text style={styles.taggedLabel}>TAGGED</Text>
                  {taggedPeople.map((person) => <Pressable key={person.id} onPress={() => {
                    setTaggedPeople((current) => current.filter((tagged) => tagged.id !== person.id));
                    setCaption((current) => current.replace(new RegExp(`(^|\\s)@${escapeRegExp(person.username)}(?=$|\\s)`, "i"), "$1").replace(/\s{2,}/g, " "));
                  }} style={styles.tagChip}><Text style={styles.tagChipText}>@{person.username}</Text><Ionicons name="close" size={12} color={colors.violetLight} /></Pressable>)}
                </View>
              ) : null}
              {image ? (
                <View style={styles.imagePreviewWrap}><Image source={{ uri: image.uri }} resizeMode="cover" style={styles.imagePreview} /><Pressable onPress={() => setImage(null)} style={styles.removeImage}><Ionicons name="close" size={15} color="#FFFFFF" /></Pressable></View>
              ) : null}
              {mode === "Reel" ? (
                video ? <View style={styles.videoPreview}><View style={styles.uploadIcon}><Ionicons name="play" size={19} color={colors.violetLight} /></View><View style={{ flex: 1 }}><Text style={styles.uploadTitle}>{video.fileName ?? "Video selected"}</Text><Text style={styles.uploadCopy}>Ready to upload as a Reel</Text></View><Pressable onPress={() => setVideo(null)} style={styles.removeImage}><Ionicons name="close" size={15} color="#FFFFFF" /></Pressable></View>
                  : <Pressable onPress={() => void chooseVideo()} style={styles.uploadPlaceholder}><LinearGradient colors={["rgba(124,58,237,0.12)", "rgba(6,182,212,0.08)"]} style={StyleSheet.absoluteFill} /><View style={styles.uploadIcon}><Ionicons name="videocam-outline" size={21} color={colors.violetLight} /></View><Text style={styles.uploadTitle}>Choose a video for your Reel</Text><Text style={styles.uploadCopy}>Select a clip from your camera roll</Text><View style={styles.uploadButton}><Ionicons name="add" size={14} color={colors.text} /><Text style={styles.uploadButtonText}>Choose video</Text></View></Pressable>
              ) : !image ? <Pressable onPress={() => void chooseImage()} style={styles.uploadPlaceholder}><LinearGradient colors={["rgba(124,58,237,0.12)", "rgba(6,182,212,0.08)"]} style={StyleSheet.absoluteFill} /><View style={styles.uploadIcon}><Ionicons name="images-outline" size={21} color={colors.violetLight} /></View><Text style={styles.uploadTitle}>Add a photo</Text><Text style={styles.uploadCopy}>Pick a moment from your camera roll</Text><View style={styles.uploadButton}><Ionicons name="add" size={14} color={colors.text} /><Text style={styles.uploadButtonText}>Choose photo</Text></View></Pressable> : null}
            </View>
            <Text style={styles.editorLabel}>MAKE IT YOURS</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.editorTools}>
              {[
                { label: "Trim", icon: "cut-outline" as const },
                { label: "Captions", icon: "text-outline" as const },
                { label: "Audio", icon: "musical-notes-outline" as const },
                { label: "Effects", icon: "color-wand-outline" as const },
                { label: "Tag people", icon: "person-add-outline" as const },
                { label: "Location", icon: "location-outline" as const }
              ].map((tool) => <Pressable key={tool.label} onPress={() => setEditorTool((value) => value === tool.label ? "" : tool.label)} style={[styles.toolButton, editorTool === tool.label && styles.toolActive]}><Ionicons name={tool.icon} size={13} color={editorTool === tool.label ? colors.violetLight : colors.textMuted} /><Text style={[styles.toolText, editorTool === tool.label && { color: colors.text }]}>{tool.label}</Text></Pressable>)}
            </ScrollView>
            {editorTool ? <Text style={styles.toolHint}>{editorTool === "Tag people" ? "Type @ in your caption and choose an account to mention." : `${editorTool} tools are available when editing video in the full creator studio.`}</Text> : null}
            <View style={styles.aiRow}><View style={styles.aiIcon}><Ionicons name="sparkles" size={15} color={colors.cyan} /></View><View style={{ flex: 1 }}><Text style={styles.aiTitle}>AI-generated content</Text><Text style={styles.aiCopy}>Label this post if it was made with generative AI.</Text></View><Pressable onPress={() => setAiGenerated((value) => !value)} style={[styles.toggle, aiGenerated && styles.toggleOn]}><View style={[styles.toggleThumb, aiGenerated && styles.toggleThumbOn]} /></Pressable></View>
            {mode === "Reel" ? <View style={styles.trialCard}><Ionicons name="flask-outline" size={17} color={colors.violetLight} /><View style={{ flex: 1 }}><Text style={styles.aiTitle}>Your Reels · {Math.min(reelCount, 2)}/2</Text><Text style={styles.aiCopy}>{reelCount >= 2 ? "You’ve reached your two-Reel limit." : "Share a video clip. You can create up to two Reels."}</Text></View><Pill label={reelCount >= 2 ? "FULL" : "2 MAX"} active /></View> : null}
          </ScrollView>
          <View style={styles.bottomActions}><Pressable onPress={() => onNotice("Draft autosave is available for this session.")} style={styles.draftButton}><Ionicons name="bookmark-outline" size={16} color={colors.textMuted} /><Text style={styles.draftText}>Save draft</Text></Pressable><AppButton title={busy ? (mode === "Reel" ? "Processing…" : "Sharing…") : mode === "Post" ? "Share post" : mode === "Reel" ? "Publish Reel" : `Continue with ${mode}`} onPress={() => void publish()} loading={busy} disabled={busy || (mode === "Reel" && reelCount >= 2)} icon={busy ? undefined : <Ionicons name="arrow-up" size={16} color="#FFFFFF" />} style={{ flex: 1 }} /></View>
          {busy ? <View style={styles.busyIndicator}><ActivityIndicator color={colors.violetLight} /><Text numberOfLines={1} style={styles.busyText}>{publishStatus}</Text></View> : null}
        </GlassSurface>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, backgroundColor: "rgba(0,0,0,0.72)", justifyContent: "flex-end", alignItems: "center" },
  sheet: { borderTopLeftRadius: 28, borderTopRightRadius: 28, paddingHorizontal: 18, paddingBottom: 18, alignSelf: "center" },
  handle: { width: 39, height: 4, borderRadius: 3, backgroundColor: "#484852", alignSelf: "center", marginTop: 9, marginBottom: 15 },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 13 },
  overline: { color: colors.textQuiet, fontSize: 8, letterSpacing: 1.4, fontWeight: "700", marginBottom: 3 },
  title: { color: colors.text, fontSize: 21, fontWeight: "800", letterSpacing: -0.5 },
  close: { width: 34, height: 34, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: colors.surfaceElevated },
  modeRail: { gap: 8, paddingVertical: 5, paddingBottom: 13 },
  modeCard: { height: 58, minWidth: 76, flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 5, paddingHorizontal: 10, borderRadius: 15, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  modeActive: { backgroundColor: "rgba(124,58,237,0.16)", borderColor: "rgba(167,139,250,0.42)" },
  modeName: { color: colors.textMuted, fontSize: 8, fontWeight: "600" },
  composeCard: { padding: 14, borderRadius: 18, backgroundColor: "rgba(9,9,11,0.42)", borderWidth: 1, borderColor: colors.border },
  composeTop: { flexDirection: "row", alignItems: "center", gap: 9 },
  composeTopCompact: { flexWrap: "wrap" },
  composeIdentity: { flexShrink: 1 },
  composeIdentityCompact: { flex: 1, minWidth: 0 },
  composeAvatar: { width: 36, height: 36, borderRadius: 13, backgroundColor: colors.violet, alignItems: "center", justifyContent: "center" },
  avatarInitial: { color: "#FFFFFF", fontSize: 15, fontWeight: "800" },
  composeName: { color: colors.text, fontSize: 10, fontWeight: "700" },
  composeHint: { color: colors.textQuiet, fontSize: 8, marginTop: 3 },
  mentionSuggestions: { borderWidth: 1, borderColor: colors.borderStrong, borderRadius: 13, backgroundColor: colors.surface, marginTop: 7, overflow: "hidden" },
  mentionSuggestion: { minHeight: 48, flexDirection: "row", alignItems: "center", gap: 9, paddingHorizontal: 10, borderBottomWidth: 1, borderBottomColor: colors.border },
  mentionAvatar: { width: 30, height: 30, borderRadius: 15, backgroundColor: "rgba(124,58,237,0.28)", alignItems: "center", justifyContent: "center" },
  mentionAvatarText: { color: colors.text, fontSize: 12, fontWeight: "700" },
  mentionName: { color: colors.text, fontSize: 10, fontWeight: "600" },
  mentionHandle: { color: colors.textQuiet, fontSize: 9, marginTop: 2 },
  taggedPeople: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, marginTop: 10 },
  taggedLabel: { color: colors.textQuiet, fontSize: 8, letterSpacing: 1 },
  tagChip: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 5, borderRadius: 99, backgroundColor: "rgba(124,58,237,0.14)", borderWidth: 1, borderColor: "rgba(167,139,250,0.25)" },
  tagChipText: { color: colors.violetLight, fontSize: 9, fontWeight: "600" },
  audience: { flexDirection: "row", alignItems: "center", gap: 4, marginLeft: "auto", paddingHorizontal: 8, paddingVertical: 7, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  audienceText: { color: colors.textMuted, fontSize: 8, fontWeight: "600" },
  audienceCompact: { marginLeft: 45, marginTop: 4 },
  captionInput: { minHeight: 62, maxHeight: 132, color: colors.text, fontSize: 12, lineHeight: 19, marginTop: 10, paddingTop: 0 },
  uploadPlaceholder: { minHeight: 108, overflow: "hidden", borderWidth: 1, borderStyle: "dashed", borderColor: "rgba(167,139,250,0.28)", borderRadius: 15, alignItems: "center", justifyContent: "center", paddingVertical: 15 },
  uploadIcon: { width: 38, height: 38, borderRadius: 13, backgroundColor: "rgba(124,58,237,0.14)", alignItems: "center", justifyContent: "center" },
  uploadTitle: { color: colors.text, fontSize: 10, fontWeight: "700", marginTop: 7 },
  uploadCopy: { color: colors.textQuiet, fontSize: 8, marginTop: 3 },
  uploadButton: { flexDirection: "row", alignItems: "center", gap: 3, paddingHorizontal: 9, paddingVertical: 6, backgroundColor: colors.surfaceElevated, borderRadius: 8, marginTop: 9 },
  uploadButtonText: { color: colors.text, fontSize: 8, fontWeight: "600" },
  imagePreviewWrap: { height: 168, overflow: "hidden", borderRadius: 14, marginBottom: 4 },
  imagePreview: { width: "100%", height: "100%" },
  videoPreview: { minHeight: 76, flexDirection: "row", alignItems: "center", gap: 12, padding: 12, borderRadius: 14, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  removeImage: { position: "absolute", right: 9, top: 9, width: 27, height: 27, borderRadius: 10, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(9,9,11,0.65)" },
  editorLabel: { color: colors.textQuiet, letterSpacing: 1.1, fontSize: 8, fontWeight: "700", marginTop: 11, marginBottom: 7 },
  editorTools: { flexDirection: "row", alignItems: "center", gap: 6, paddingRight: 8 },
  toolButton: { flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 11, height: 32, borderRadius: 99, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  toolActive: { backgroundColor: "rgba(124,58,237,0.14)", borderColor: "rgba(167,139,250,0.34)" },
  toolText: { color: colors.textMuted, fontSize: 9, fontWeight: "700" },
  toolHint: { color: colors.textQuiet, fontSize: 8, lineHeight: 13, marginTop: 6 },
  aiRow: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 9, marginTop: 4, borderBottomWidth: 1, borderColor: colors.border },
  aiIcon: { width: 30, height: 30, borderRadius: 11, backgroundColor: "rgba(6,182,212,0.12)", alignItems: "center", justifyContent: "center" },
  aiTitle: { color: colors.text, fontSize: 9, fontWeight: "700" },
  aiCopy: { color: colors.textQuiet, fontSize: 8, lineHeight: 12, marginTop: 3 },
  toggle: { width: 37, height: 21, borderRadius: 12, backgroundColor: "#33333D", padding: 3, justifyContent: "center" },
  toggleOn: { backgroundColor: colors.violet },
  toggleThumb: { width: 15, height: 15, borderRadius: 8, backgroundColor: "#FFFFFF" },
  toggleThumbOn: { alignSelf: "flex-end" },
  trialCard: { flexDirection: "row", alignItems: "center", gap: 9, paddingVertical: 9, borderBottomWidth: 1, borderColor: colors.border },
  bottomActions: { flexDirection: "row", gap: 10, paddingTop: 13, alignItems: "center" },
  draftButton: { height: 48, flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 10 },
  draftText: { color: colors.textMuted, fontSize: 9, fontWeight: "600" },
  busyIndicator: { position: "absolute", bottom: 75, left: 18, right: 18, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8 },
  busyText: { flexShrink: 1, color: colors.textMuted, fontSize: 9 }
});
