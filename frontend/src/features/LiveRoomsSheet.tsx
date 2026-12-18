import { useEffect, useRef, useState } from "react";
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
import { LinearGradient } from "expo-linear-gradient";
import Animated, { FadeInUp, FadeOutUp } from "react-native-reanimated";
import { io, type Socket } from "socket.io-client";
import {
  createLiveRoom,
  endLiveRoom,
  fetchLiveMessages,
  fetchLiveRooms,
  getApiOrigin,
  getStoredAccessToken,
  type LiveRoomMessage,
  type LiveRoomSummary,
  type UserProfile
} from "../services/api";
import { colors, radius, spacing } from "../theme/tokens";
import { AppButton, Avatar } from "../components/Primitives";
import { paletteFor } from "./ReelCommentsSheet";

type LiveAck = { ok: boolean; error?: string; viewerCount?: number; message?: LiveRoomMessage };
type FloatingReaction = { id: string; emoji: string; left: number; bottom: number };
const LIVE_REACTIONS = ["❤️", "😂", "🔥", "👏", "✨", "😍", "🙌", "💜"];

export function LiveRoomsSheet({
  visible,
  authenticated,
  user,
  onClose,
  onSignIn,
  onNotice
}: {
  visible: boolean;
  authenticated: boolean;
  user: UserProfile | null;
  onClose: () => void;
  onSignIn: () => void;
  onNotice: (message: string) => void;
}) {
  const [rooms, setRooms] = useState<LiveRoomSummary[]>([]);
  const [activeRoom, setActiveRoom] = useState<LiveRoomSummary | null>(null);
  const [messages, setMessages] = useState<LiveRoomMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [title, setTitle] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [connected, setConnected] = useState(false);
  const [viewerCount, setViewerCount] = useState(0);
  const [floatingReactions, setFloatingReactions] = useState<FloatingReaction[]>([]);
  const [someoneTyping, setSomeoneTyping] = useState(false);
  const socketRef = useRef<Socket | null>(null);
  const typingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const typingClearRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reactionTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const localTypingRoomRef = useRef<string | null>(null);

  const pushReaction = (emoji: string) => {
    const entry: FloatingReaction = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      emoji,
      left: 10 + Math.random() * 72,
      bottom: 96 + Math.random() * 90
    };
    setFloatingReactions((current) => [...current.slice(-14), entry]);
    const timer = setTimeout(() => {
      reactionTimersRef.current.delete(timer);
      setFloatingReactions((current) => current.filter((item) => item.id !== entry.id));
    }, 2200);
    reactionTimersRef.current.add(timer);
  };

  useEffect(() => {
    return () => {
      for (const timer of reactionTimersRef.current) clearTimeout(timer);
      reactionTimersRef.current.clear();
    };
  }, []);

  useEffect(() => {
    if (!visible || !authenticated) return;
    let active = true;
    setLoading(true);
    fetchLiveRooms()
      .then(({ items }) => { if (active) setRooms(items); })
      .catch((error: unknown) => { if (active) onNotice(error instanceof Error ? error.message : "Could not load live rooms."); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [visible, authenticated, onNotice]);

  useEffect(() => {
    if (!visible || !authenticated || !activeRoom) return;
    const token = getStoredAccessToken();
    if (!token) {
      onNotice("Sign in again to join the live chat.");
      return;
    }

    let active = true;
    setMessages([]);
    setConnected(false);
    setFloatingReactions([]);
    fetchLiveMessages(activeRoom.id)
      .then(({ items }) => {
        if (active) setMessages((current) => mergeMessages(current, items));
      })
      .catch((error: unknown) => {
        if (active) onNotice(error instanceof Error ? error.message : "Could not load live chat history.");
      });

    const socket = io(getApiOrigin(), {
      auth: { token },
      transports: ["websocket", "polling"]
    });
    socketRef.current = socket;
    socket.on("connect", () => {
      socket.emit("live:join", { roomId: activeRoom.id }, (ack: LiveAck) => {
        if (!active) return;
        if (!ack.ok) {
          onNotice(ack.error ?? "Could not join this live room.");
          return;
        }
        setConnected(true);
        setViewerCount(ack.viewerCount ?? 0);
      });
    });
    socket.on("disconnect", () => { if (active) setConnected(false); });
    socket.on("live:viewer-count", (event: { roomId: string; viewerCount: number }) => {
      if (active && event.roomId === activeRoom.id) setViewerCount(event.viewerCount);
    });
    socket.on("live:chat:new", (message: LiveRoomMessage) => {
      if (active && message.roomId === activeRoom.id) setMessages((current) => mergeMessages(current, [message]));
    });
    socket.on("live:reaction", (event: { roomId: string; emoji: string }) => {
      if (active && event.roomId === activeRoom.id) pushReaction(event.emoji);
    });
    socket.on("live:typing", (event: { roomId: string; userId: string; isTyping: boolean }) => {
      if (!active || event.roomId !== activeRoom.id || event.userId === user?.id) return;
      setSomeoneTyping(event.isTyping);
      if (typingClearRef.current) clearTimeout(typingClearRef.current);
      if (event.isTyping) typingClearRef.current = setTimeout(() => setSomeoneTyping(false), 2500);
    });
    socket.on("connect_error", (error: Error) => {
      if (active) onNotice(`Live chat connection failed: ${error.message}`);
    });

    return () => {
      active = false;
      if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
      if (localTypingRoomRef.current === activeRoom.id) localTypingRoomRef.current = null;
      if (typingClearRef.current) clearTimeout(typingClearRef.current);
      socket.emit("live:leave", { roomId: activeRoom.id });
      socket.disconnect();
      socketRef.current = null;
      setConnected(false);
    };
  }, [visible, authenticated, activeRoom?.id, onNotice, user?.id]);

  const close = () => {
    setActiveRoom(null);
    setDraft("");
    setFloatingReactions([]);
    onClose();
  };

  const startLive = async () => {
    if (!authenticated) {
      onSignIn();
      return;
    }
    const roomTitle = title.trim();
    if (!roomTitle) {
      onNotice("Add a title for your live room.");
      return;
    }
    setBusy(true);
    try {
      const { room } = await createLiveRoom(roomTitle);
      setRooms((current) => [room, ...current.filter((item) => item.id !== room.id)]);
      setTitle("");
      setActiveRoom(room);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "Could not start your live room.");
    } finally {
      setBusy(false);
    }
  };

  const send = () => {
    const body = draft.trim();
    const socket = socketRef.current;
    if (!body || !activeRoom || !socket || !connected) return;
    setDraft("");
    setSomeoneTyping(false);
    if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
    localTypingRoomRef.current = null;
    socket.emit("live:typing", { roomId: activeRoom.id, isTyping: false });
    socket.emit("live:chat", { roomId: activeRoom.id, body }, (ack: LiveAck) => {
      if (!ack.ok) {
        setDraft(body);
        onNotice(ack.error ?? "Message could not be sent.");
        return;
      }
      if (ack.message) setMessages((current) => mergeMessages(current, [ack.message!]));
    });
  };

  const changeDraft = (value: string) => {
    setDraft(value);
    const socket = socketRef.current;
    if (!activeRoom || !socket?.connected) return;
    if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
    if (value.trim()) {
      if (localTypingRoomRef.current !== activeRoom.id) {
        socket.emit("live:typing", { roomId: activeRoom.id, isTyping: true });
        localTypingRoomRef.current = activeRoom.id;
      }
      const roomId = activeRoom.id;
      typingTimerRef.current = setTimeout(() => {
        socket.emit("live:typing", { roomId, isTyping: false });
        if (localTypingRoomRef.current === roomId) localTypingRoomRef.current = null;
      }, 1200);
    } else if (localTypingRoomRef.current === activeRoom.id) {
      socket.emit("live:typing", { roomId: activeRoom.id, isTyping: false });
      localTypingRoomRef.current = null;
    }
  };

  const sendReaction = (emoji: string) => {
    if (!authenticated) {
      onSignIn();
      return;
    }
    if (!activeRoom || !connected) return;
    socketRef.current?.emit("live:reaction", { roomId: activeRoom.id, emoji });
  };

  const stopLive = async () => {
    if (!activeRoom) return;
    setBusy(true);
    try {
      await endLiveRoom(activeRoom.id);
      setRooms((current) => current.filter((room) => room.id !== activeRoom.id));
      setActiveRoom(null);
      onNotice("Your live room has ended.");
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "Could not end the live room.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={close} statusBarTranslucent>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={styles.overlay}>
        <Pressable onPress={close} style={StyleSheet.absoluteFill} accessibilityLabel="Close live rooms" />
        <View style={styles.sheet}>
          <View style={styles.handle} />
          <View style={styles.header}>
            <View style={styles.headerText}>
              <Text style={styles.overline}>VYZU LIVE · WECHAT-STYLE CHANNELS</Text>
              <Text style={styles.title}>{activeRoom ? "Live room" : "Live now"}</Text>
            </View>
            <Pressable onPress={close} accessibilityLabel="Close" style={styles.closeButton}>
              <Ionicons name="close" size={19} color={colors.text} />
            </Pressable>
          </View>

          {activeRoom ? (
            <View style={styles.activeRoom}>
              <LinearGradient colors={["#2B1055", "#102D3A", "#0B0B10"]} style={StyleSheet.absoluteFill} />
              <View style={styles.stageGlowOne} pointerEvents="none" />
              <View style={styles.stageGlowTwo} pointerEvents="none" />
              <View style={styles.liveBar}>
                <View style={styles.liveBadge}><View style={styles.liveDot} /><Text style={styles.liveBadgeText}>LIVE</Text></View>
                <View style={styles.viewerBadge}><Ionicons name="people" size={13} color="#FFFFFF" /><Text style={styles.viewerText}>{viewerCount} watching</Text></View>
                <View style={[styles.connectionBadge, connected && styles.connectionBadgeLive]}>
                  <View style={[styles.connectionDot, connected && styles.connectionDotLive]} />
                  <Text style={styles.connectionText}>{connected ? "Realtime" : "Connecting"}</Text>
                </View>
                <Pressable onPress={close} accessibilityLabel="Leave live room" style={styles.leaveButton}><Ionicons name="exit-outline" size={17} color="#FFFFFF" /></Pressable>
              </View>

              <View style={styles.stage}>
                <View style={styles.hostRing}>
                  <Avatar
                    initials={activeRoom.host.displayName.slice(0, 1).toUpperCase()}
                    colors={paletteFor(activeRoom.host.id)}
                    size={62}
                  />
                  <View style={styles.hostLiveDot} />
                </View>
                <Text numberOfLines={2} style={styles.roomTitle}>{activeRoom.title}</Text>
                <View style={styles.hostRow}>
                  <Text style={styles.hostName}>@{activeRoom.host.username}</Text>
                  {activeRoom.host.isVerified ? <Ionicons name="checkmark-circle" size={13} color={colors.cyan} /> : null}
                  {activeRoom.host.id === user?.id ? <View style={styles.hostBadge}><Text style={styles.hostBadgeText}>HOST</Text></View> : null}
                </View>
                <View style={styles.pinnedNotice}>
                  <Ionicons name="megaphone-outline" size={12} color={colors.amber} />
                  <Text style={styles.pinnedText}>Be kind. Chat floats live across everyone watching.</Text>
                </View>
              </View>

              {floatingReactions.map((item) => (
                <Animated.View
                  key={item.id}
                  entering={FadeInUp.duration(200)}
                  exiting={FadeOutUp.duration(260)}
                  pointerEvents="none"
                  style={[styles.floatingReaction, { left: `${item.left}%`, bottom: item.bottom }]}
                >
                  <Text style={styles.floatingReactionEmoji}>{item.emoji}</Text>
                </Animated.View>
              ))}

              <ScrollView
                style={styles.chatList}
                contentContainerStyle={styles.chatContent}
                keyboardShouldPersistTaps="handled"
              >
                {messages.length ? messages.map((message) => {
                  const mine = message.senderId === user?.id;
                  return (
                    <View key={message.id} style={[styles.chatMessage, mine && styles.chatMessageMine]}>
                      <View style={styles.chatMessageMeta}>
                        <Text style={[styles.chatSender, { color: senderColor(message.senderId) }]}>{mine ? "You" : message.sender.displayName}</Text>
                        <Text style={styles.chatHandle}>@{message.sender.username}</Text>
                      </View>
                      <Text style={styles.chatBody}>{message.body}</Text>
                    </View>
                  );
                }) : (
                  <View style={styles.chatEmptyWrap}>
                    <Ionicons name="chatbubbles-outline" size={20} color="rgba(255,255,255,0.55)" />
                    <Text style={styles.chatEmpty}>Say hello and start the conversation.</Text>
                  </View>
                )}
                {someoneTyping ? <Text style={styles.typingLabel}>Someone is typing…</Text> : null}
              </ScrollView>

              <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.reactions} contentContainerStyle={styles.reactionsContent}>
                {LIVE_REACTIONS.map((emoji) => (
                  <Pressable key={emoji} onPress={() => sendReaction(emoji)} style={styles.reactionButton}>
                    <Text style={styles.reactionEmoji}>{emoji}</Text>
                  </Pressable>
                ))}
              </ScrollView>

              <View style={styles.composer}>
                <TextInput
                  accessibilityLabel="Live chat message"
                  value={draft}
                  onChangeText={changeDraft}
                  onSubmitEditing={send}
                  placeholder={connected ? "Say something kind…" : "Connecting to live chat…"}
                  placeholderTextColor={colors.textQuiet}
                  editable={connected}
                  maxLength={2000}
                  returnKeyType="send"
                  style={styles.input}
                />
                <Pressable onPress={send} disabled={!connected || !draft.trim()} accessibilityLabel="Send live message" style={[styles.sendButton, (!connected || !draft.trim()) && styles.disabledButton]}>
                  <Ionicons name="arrow-up" size={18} color="#FFFFFF" />
                </Pressable>
              </View>
              {user?.id === activeRoom.host.id ? (
                <AppButton title={busy ? "Ending live…" : "End live room"} onPress={() => { void stopLive(); }} disabled={busy} variant="outline" style={styles.endButton} />
              ) : null}
            </View>
          ) : !authenticated ? (
            <View style={styles.gate}>
              <View style={styles.gateIcon}><Ionicons name="videocam-outline" size={24} color={colors.violetLight} /></View>
              <Text style={styles.gateTitle}>Join the live conversation</Text>
              <Text style={styles.gateCopy}>Sign in to discover live rooms, chat with creators, and send reactions.</Text>
              <AppButton title="Sign in" onPress={onSignIn} style={styles.primaryButton} />
            </View>
          ) : (
            <>
              <LinearGradient colors={["rgba(124,58,237,0.22)", "rgba(6,182,212,0.12)"]} style={styles.createCard}>
                <View style={{ flex: 1, gap: 4 }}>
                  <Text style={styles.createTitle}>Go live in seconds</Text>
                  <Text style={styles.createCopy}>Create a room, share the title, and chat with floating reactions in real time.</Text>
                </View>
                <View style={styles.createIcon}><Ionicons name="radio" size={20} color={colors.cyan} /></View>
              </LinearGradient>
              <TextInput
                accessibilityLabel="Live room title"
                value={title}
                onChangeText={setTitle}
                placeholder="What are we talking about?"
                placeholderTextColor={colors.textQuiet}
                maxLength={200}
                returnKeyType="go"
                onSubmitEditing={() => { void startLive(); }}
                style={styles.titleInput}
              />
              <AppButton title={busy ? "Starting…" : "Start live room"} onPress={() => { void startLive(); }} disabled={busy} icon={<Ionicons name="radio" size={16} color="#FFFFFF" />} />
              <View style={styles.roomsHeadingRow}>
                <Text style={styles.roomsHeading}>People live now</Text>
                <Text style={styles.roomsCount}>{rooms.length} room{rooms.length === 1 ? "" : "s"}</Text>
              </View>
              <ScrollView style={styles.roomList} contentContainerStyle={styles.roomListContent} keyboardShouldPersistTaps="handled">
                {loading ? <ActivityIndicator color={colors.violetLight} style={styles.loading} /> : null}
                {!loading && rooms.length === 0 ? <Text style={styles.noRooms}>No one is live yet. Start a room and be the first.</Text> : null}
                {rooms.map((room) => (
                  <Pressable key={room.id} onPress={() => setActiveRoom(room)} style={styles.roomCard}>
                    <View style={styles.roomAvatarWrap}>
                      <Avatar initials={room.host.displayName.slice(0, 1).toUpperCase()} colors={paletteFor(room.host.id)} size={42} />
                      <View style={styles.roomLiveDot} />
                    </View>
                    <View style={styles.roomText}>
                      <Text numberOfLines={1} style={styles.roomName}>{room.title}</Text>
                      <Text numberOfLines={1} style={styles.roomHost}>{room.host.displayName} · {room._count.messages} messages</Text>
                    </View>
                    <View style={styles.joinPill}><View style={styles.liveDotSmall} /><Text style={styles.joinText}>Join</Text><Ionicons name="chevron-forward" size={13} color={colors.violetLight} /></View>
                  </Pressable>
                ))}
              </ScrollView>
            </>
          )}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const SENDER_COLORS = ["#7DD3FC", "#F0ABFC", "#FCD34D", "#86EFAC", "#FDBA74", "#A5B4FC"];

function senderColor(userId: string) {
  let hash = 0;
  for (let position = 0; position < userId.length; position += 1) {
    hash = (hash * 31 + userId.charCodeAt(position)) >>> 0;
  }
  return SENDER_COLORS[hash % SENDER_COLORS.length]!;
}

function mergeMessages(current: LiveRoomMessage[], incoming: LiveRoomMessage[]) {
  const byId = new Map(current.map((message) => [message.id, message]));
  for (const message of incoming) byId.set(message.id, message);
  return [...byId.values()].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(0,0,0,0.68)" },
  sheet: { height: "92%", width: "100%", maxWidth: 620, alignSelf: "center", overflow: "hidden", paddingHorizontal: spacing.md, paddingBottom: 16, borderTopLeftRadius: 28, borderTopRightRadius: 28, backgroundColor: colors.background, borderWidth: 1, borderColor: colors.borderStrong },
  handle: { width: 40, height: 4, borderRadius: 3, backgroundColor: "#484852", alignSelf: "center", marginTop: 9, marginBottom: 12 },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 12 },
  headerText: { gap: 3 },
  overline: { color: colors.cyan, fontSize: 8, fontWeight: "800", letterSpacing: 1.5 },
  title: { color: colors.text, fontSize: 22, fontWeight: "800", letterSpacing: -0.5 },
  closeButton: { width: 36, height: 36, borderRadius: 13, alignItems: "center", justifyContent: "center", backgroundColor: colors.surfaceElevated },
  createCard: { padding: 13, flexDirection: "row", alignItems: "center", gap: 12, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, marginBottom: 10 },
  createIcon: { width: 42, height: 42, borderRadius: 15, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(6,182,212,0.14)" },
  createTitle: { color: colors.text, fontSize: 14, fontWeight: "800" },
  createCopy: { color: colors.textMuted, fontSize: 10, lineHeight: 15 },
  titleInput: { height: 44, paddingHorizontal: 12, borderRadius: 12, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, color: colors.text, fontSize: 11, marginBottom: 10 },
  roomsHeadingRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: 16, marginBottom: 8 },
  roomsHeading: { color: colors.text, fontSize: 13, fontWeight: "800" },
  roomsCount: { color: colors.textQuiet, fontSize: 9, fontWeight: "700" },
  roomList: { flex: 1 },
  roomListContent: { gap: 8, paddingBottom: 12 },
  loading: { padding: 18 },
  noRooms: { paddingVertical: 18, color: colors.textMuted, fontSize: 11, textAlign: "center" },
  roomCard: { flexDirection: "row", alignItems: "center", gap: 11, padding: 11, borderRadius: 16, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  roomAvatarWrap: { position: "relative" },
  roomLiveDot: { position: "absolute", right: -1, bottom: -1, width: 12, height: 12, borderRadius: 6, backgroundColor: colors.rose, borderWidth: 2, borderColor: colors.surface },
  roomText: { flex: 1, gap: 4 },
  roomName: { color: colors.text, fontSize: 11.5, fontWeight: "800" },
  roomHost: { color: colors.textQuiet, fontSize: 9 },
  joinPill: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 9, paddingVertical: 7, borderRadius: 10, backgroundColor: "rgba(124,58,237,0.16)" },
  joinText: { color: colors.violetLight, fontSize: 9, fontWeight: "800" },
  liveDotSmall: { width: 6, height: 6, borderRadius: 3, backgroundColor: colors.rose },
  gate: { alignItems: "center", justifyContent: "center", paddingHorizontal: 22, flex: 1, gap: 10 },
  gateIcon: { width: 56, height: 56, borderRadius: 20, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(124,58,237,0.14)" },
  gateTitle: { color: colors.text, fontSize: 16, fontWeight: "700" },
  gateCopy: { color: colors.textMuted, fontSize: 11, lineHeight: 17, textAlign: "center", marginBottom: 8 },
  primaryButton: { minWidth: 150 },
  activeRoom: { flex: 1, overflow: "hidden", borderRadius: radius.md, backgroundColor: "#0E0A18", borderWidth: 1, borderColor: "rgba(255,255,255,0.12)" },
  stageGlowOne: { position: "absolute", top: -80, left: -60, width: 240, height: 240, borderRadius: 120, backgroundColor: "rgba(192,38,211,0.22)" },
  stageGlowTwo: { position: "absolute", top: 40, right: -90, width: 240, height: 240, borderRadius: 120, backgroundColor: "rgba(6,182,212,0.2)" },
  liveBar: { flexDirection: "row", alignItems: "center", gap: 7, paddingHorizontal: 11, paddingVertical: 9 },
  liveBadge: { flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 9, paddingVertical: 5, borderRadius: 8, backgroundColor: colors.rose },
  liveDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: "#FFFFFF" },
  liveBadgeText: { color: "#FFFFFF", fontSize: 9, fontWeight: "800", letterSpacing: 0.5 },
  viewerBadge: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 5, borderRadius: 8, backgroundColor: "rgba(9,9,11,0.42)" },
  viewerText: { color: "#FFFFFF", fontSize: 9, fontWeight: "700" },
  connectionBadge: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 7, paddingVertical: 5, borderRadius: 8, backgroundColor: "rgba(9,9,11,0.42)" },
  connectionBadgeLive: { backgroundColor: "rgba(16,185,129,0.2)" },
  connectionDot: { width: 5, height: 5, borderRadius: 3, backgroundColor: colors.amber },
  connectionDotLive: { backgroundColor: colors.green },
  connectionText: { color: "rgba(255,255,255,0.82)", fontSize: 8, fontWeight: "700" },
  leaveButton: { marginLeft: "auto", width: 30, height: 30, alignItems: "center", justifyContent: "center", borderRadius: 10, backgroundColor: "rgba(9,9,11,0.42)" },
  stage: { alignItems: "center", justifyContent: "center", minHeight: 158, paddingHorizontal: 20, paddingBottom: 8 },
  hostRing: { width: 74, height: 74, borderRadius: 37, alignItems: "center", justifyContent: "center", borderWidth: 2, borderColor: "rgba(255,255,255,0.55)", backgroundColor: "rgba(255,255,255,0.08)", marginBottom: 10 },
  hostLiveDot: { position: "absolute", bottom: 3, right: 3, width: 14, height: 14, borderRadius: 7, backgroundColor: colors.rose, borderWidth: 2, borderColor: "#1B1030" },
  roomTitle: { color: "#FFFFFF", fontSize: 17, fontWeight: "800", textAlign: "center", letterSpacing: -0.3 },
  hostRow: { flexDirection: "row", alignItems: "center", gap: 5, marginTop: 5 },
  hostName: { color: "rgba(255,255,255,0.82)", fontSize: 10, fontWeight: "600" },
  hostBadge: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 6, backgroundColor: "rgba(251,191,36,0.22)", borderWidth: 1, borderColor: "rgba(251,191,36,0.5)" },
  hostBadgeText: { color: colors.amber, fontSize: 8, fontWeight: "800" },
  pinnedNotice: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 11, paddingHorizontal: 11, paddingVertical: 6, borderRadius: 99, backgroundColor: "rgba(9,9,11,0.4)", borderWidth: 1, borderColor: "rgba(255,255,255,0.1)" },
  pinnedText: { color: "rgba(255,255,255,0.78)", fontSize: 9, fontWeight: "600" },
  floatingReaction: { position: "absolute", zIndex: 4 },
  floatingReactionEmoji: { fontSize: 30 },
  chatList: { flex: 1, marginTop: 4, paddingHorizontal: 12 },
  chatContent: { gap: 7, paddingBottom: 8 },
  chatMessage: { alignSelf: "flex-start", maxWidth: "88%", paddingHorizontal: 11, paddingVertical: 7, borderRadius: 14, borderBottomLeftRadius: 4, backgroundColor: "rgba(9,9,11,0.56)", borderWidth: 1, borderColor: "rgba(255,255,255,0.08)" },
  chatMessageMine: { alignSelf: "flex-end", borderBottomLeftRadius: 14, borderBottomRightRadius: 4, backgroundColor: "rgba(124,58,237,0.36)", borderColor: "rgba(167,139,250,0.35)" },
  chatMessageMeta: { flexDirection: "row", alignItems: "baseline", gap: 5, marginBottom: 2 },
  chatSender: { fontSize: 9, fontWeight: "800" },
  chatHandle: { color: "rgba(255,255,255,0.45)", fontSize: 8 },
  chatBody: { color: "#FFFFFF", fontSize: 11, lineHeight: 16 },
  chatEmptyWrap: { alignItems: "center", gap: 6, marginTop: 18 },
  chatEmpty: { color: "rgba(255,255,255,0.64)", fontSize: 10, textAlign: "center" },
  typingLabel: { color: colors.cyan, fontSize: 9, fontStyle: "italic", paddingVertical: 5, paddingHorizontal: 2 },
  reactions: { flexGrow: 0, paddingVertical: 6 },
  reactionsContent: { gap: 7, paddingHorizontal: 11 },
  reactionButton: { width: 40, height: 34, alignItems: "center", justifyContent: "center", borderRadius: 12, backgroundColor: "rgba(255,255,255,0.09)", borderWidth: 1, borderColor: "rgba(255,255,255,0.1)" },
  reactionEmoji: { fontSize: 17 },
  composer: { flexDirection: "row", alignItems: "center", gap: 8, marginHorizontal: 10, padding: 7, paddingLeft: 13, borderRadius: 16, backgroundColor: "rgba(9,9,11,0.62)", borderWidth: 1, borderColor: "rgba(255,255,255,0.14)" },
  input: { flex: 1, color: colors.text, fontSize: 11.5, minHeight: 35, paddingVertical: 4 },
  sendButton: { width: 35, height: 35, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: colors.violet },
  disabledButton: { opacity: 0.45 },
  endButton: { marginTop: 8, marginHorizontal: 10, minHeight: 38 }
});
