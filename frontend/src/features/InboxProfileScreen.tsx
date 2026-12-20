import { useCallback, useEffect, useRef, useState, type ComponentProps, type ComponentRef } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { io, type Socket } from "socket.io-client";
import { AppButton, Avatar, GlassSurface, SectionHeading } from "../components/Primitives";
import { demoConversations } from "./demo-data";
import { ProfileStudio } from "./ProfileStudio";
import {
  acceptConversationRequest,
  applyRocketChatToken,
  blockConversationRequest,
  createConversation,
  createNote,
  fetchConversations,
  fetchInboxIntegrations,
  fetchMessages,
  fetchNotes,
  generateRocketChatPersonalToken,
  getApiOrigin,
  getStoredAccessToken,
  isOfflineError,
  searchMentionCandidates,
  sendMessage,
  syncInboxIntegrations,
  type ConversationSummary,
  type InboxIntegrationOverview,
  type InboxIntegrationVerification,
  type InboxIntegrationStatus,
  type InboxMessage,
  type InboxNote,
  type InboxSource,
  type MentionCandidate,
  type RocketChatPersonalToken,
  type UserProfile,
  verifyInboxIntegrations
} from "../services/api";
import { decryptDirectMessage, e2eeSupported, encryptDirectMessage, isE2eePayload, ensureE2eeIdentity } from "../services/e2ee";
import { appendMirroredMessage, mirrorDraft, mirrorMyNote, readActiveVault, subscribeVault } from "../services/local-vault";
import { summarizeWithLocalModel } from "../services/local-ai";
import { usePreferences } from "../services/preferences";
import { isSpeechSupported, SPEECH_LANGS, startDictation } from "../services/speech";
import { colors, spacing } from "../theme/tokens";
import { webVerticalScrollStyle } from "../theme/web-scroll";

type ViewMode = "inbox" | "profile";
type SourceFilter = "all" | "unread" | "requests" | InboxSource;
const GROUP_TOPICS = ["general", "design", "launch", "random"] as const;
const SCHEDULE_DELAY_MS = 10_000;

function isIncomingRequest(conversation: ConversationSummary, userId?: string): boolean {
  return conversation.requestState === "PENDING" && conversation.kind === "DIRECT" && conversation.createdById !== userId;
}
type IoniconName = ComponentProps<typeof Ionicons>["name"];
type SocketAck<T> = { ok: boolean; error?: string; message?: T };

const chatReactions = ["❤️", "😂", "😮", "😢", "👍", "🔥"];

const sourceTheme: Record<InboxSource, {
  label: string;
  color: string;
  gradient: [string, string];
  icon: IoniconName;
  placeholder: string;
}> = {
  vyzu: { label: "Vyzu", color: "#A78BFA", gradient: ["#7C3AED", "#06B6D4"], icon: "sparkles", placeholder: "Write something kind…" },
  rocketchat: { label: "Rocket.Chat", color: "#F5455C", gradient: ["#F5455C", "#B91C4B"], icon: "rocket-outline", placeholder: "Message via Rocket.Chat…" },
  signal: { label: "Signal", color: "#4F8FF7", gradient: ["#3A76F0", "#60A5FA"], icon: "lock-closed", placeholder: "Message via Signal…" }
};

function sourceOfConversationId(id: string): InboxSource {
  if (id.startsWith("rc_")) return "rocketchat";
  if (id.startsWith("sig_")) return "signal";
  return "vyzu";
}

function conversationSourceOf(conversation: ConversationSummary): InboxSource {
  return conversation.source ?? sourceOfConversationId(conversation.id);
}

function messageSourceOf(message: InboxMessage): InboxSource {
  if (message.source) return message.source;
  if (message.id.startsWith("rcm_")) return "rocketchat";
  if (message.id.startsWith("sigm_")) return "signal";
  return "vyzu";
}

function conversationTitle(conversation: ConversationSummary, userId?: string): string {
  if (conversation.title) return conversation.title;
  const others = conversation.members.filter((member) => member.userId !== userId);
  if (conversation.kind === "GROUP") {
    return others.map((member) => member.user.displayName).join(", ") || "Group";
  }
  return others[0]?.user.displayName ?? conversation.members[0]?.user.displayName ?? "Conversation";
}

function formatMessageTime(iso: string) {
  return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function dayLabel(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diff = Math.round((start - day) / 86_400_000);
  if (diff === 0) return "TODAY";
  if (diff === 1) return "YESTERDAY";
  return date.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }).toUpperCase();
}

function formatRelativeTime(iso: string) {
  const date = new Date(iso);
  const time = date.getTime();
  if (Number.isNaN(time)) return "";
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((start - day) / 86_400_000);
  if (diffDays <= 0) return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (diffDays === 1) return "Yesterday";
  if (diffDays < 7) return date.toLocaleDateString([], { weekday: "short" });
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}

function integrationTone(status: InboxIntegrationStatus) {
  if (status.status === "connected") return colors.green;
  if (status.status === "error") return colors.rose;
  if (status.status === "connecting" || status.status === "syncing" || status.status === "misconfigured") return colors.amber;
  return colors.textQuiet;
}

function integrationStateLabel(status: InboxIntegrationStatus) {
  switch (status.status) {
    case "connected":
      return status.id === "rocketchat" ? `${status.rooms ?? 0} rooms live` : "listening";
    case "connecting":
      return "connecting…";
    case "syncing":
      return "syncing…";
    case "misconfigured":
      return "setup needed";
    case "error":
      return "offline";
    default:
      return "not connected";
  }
}

export function InboxProfileScreen({
  user,
  authenticated,
  onNotice,
  onSignOut,
  onSignIn,
  onOpenSettings
}: {
  user: UserProfile | null;
  authenticated: boolean;
  onNotice: (message: string) => void;
  onSignOut: () => void;
  onSignIn: () => void;
  onOpenSettings?: () => void;
}) {
  const { prefs, update: updatePrefs } = usePreferences();
  const [mode, setMode] = useState<ViewMode>("inbox");
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [activeConversation, setActiveConversation] = useState<ConversationSummary | null>(null);
  const [messages, setMessages] = useState<InboxMessage[]>([]);
  const [draftMessage, setDraftMessage] = useState("");
  const [noteDraft, setNoteDraft] = useState("");
  const [noteBusy, setNoteBusy] = useState(false);
  const [myNote, setMyNote] = useState<string | null>(null);
  const [notes, setNotes] = useState<InboxNote[]>([]);
  const [sending, setSending] = useState(false);
  const [typing, setTyping] = useState(false);
  const [peerReadAt, setPeerReadAt] = useState<string | null>(null);
  const [reactionTarget, setReactionTarget] = useState<string | null>(null);
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchText, setSearchText] = useState("");
  const [integrations, setIntegrations] = useState<InboxIntegrationOverview | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [tokenName, setTokenName] = useState("Vyzu Inbox");
  const [twoFactorCode, setTwoFactorCode] = useState("");
  const [tokenBusy, setTokenBusy] = useState(false);
  const [generatedToken, setGeneratedToken] = useState<RocketChatPersonalToken | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [verification, setVerification] = useState<InboxIntegrationVerification | null>(null);
  const [manualToken, setManualToken] = useState("");
  const [manualUserId, setManualUserId] = useState("");
  const [applyingToken, setApplyingToken] = useState(false);
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [newChatQuery, setNewChatQuery] = useState("");
  const [searchResults, setSearchResults] = useState<MentionCandidate[]>([]);
  const [selectedUsers, setSelectedUsers] = useState<MentionCandidate[]>([]);
  const [groupTitle, setGroupTitle] = useState("");
  const [vanishMode, setVanishMode] = useState(false);
  const [searchingUsers, setSearchingUsers] = useState(false);
  const [creatingChat, setCreatingChat] = useState(false);
  const [requestActionBusy, setRequestActionBusy] = useState<string | null>(null);
  const [activeTopic, setActiveTopic] = useState<string | null>(null);
  const [aiOpen, setAiOpen] = useState(false);
  const [summaryLines, setSummaryLines] = useState<string[]>([]);
  const [summaryEngine, setSummaryEngine] = useState<"on-device" | "local-model">("on-device");
  const [summarizing, setSummarizing] = useState(false);
  const [dictating, setDictating] = useState(false);
  const [speechIdx, setSpeechIdx] = useState(0);
  const [decrypted, setDecrypted] = useState<Record<string, string>>({});
  const stopDictationRef = useRef<(() => void) | null>(null);
  const socketRef = useRef<Socket | null>(null);
  const activeConversationIdRef = useRef<string | null>(null);
  const conversationsRef = useRef(conversations);
  const joinedConversationsRef = useRef(new Set<string>());
  const typingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const typingClearRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const localTypingConversationRef = useRef<string | null>(null);
  const threadScrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  conversationsRef.current = conversations;
  const { width } = useWindowDimensions();
  const maxWidth = width > 800 ? 720 : 620;
  const isSplit = width >= 980;
  const speechLang = SPEECH_LANGS[speechIdx % SPEECH_LANGS.length]!;
  const activeConversationId = activeConversation?.id ?? null;

  useEffect(() => {
    activeConversationIdRef.current = activeConversationId;
  }, [activeConversationId]);

  const loadConversations = useCallback(async () => {
    try {
      const { items } = await fetchConversations();
      setConversations(items);
    } catch (error) {
      if (isOfflineError(error)) {
        const cached = await readActiveVault().catch(() => null);
        if (cached?.conversations.length) {
          setConversations(cached.conversations);
          return;
        }
      }
      onNotice(error instanceof Error ? error.message : "Could not load messages.");
    }
  }, [onNotice]);

  const refreshIntegrations = useCallback(async () => {
    try {
      setIntegrations(await fetchInboxIntegrations());
    } catch {
      // Integration status is supplementary; the inbox still works without it.
    }
  }, []);

  const joinConversation = useCallback((conversationId: string, onJoined?: (ack: { ok: boolean; error?: string }) => void) => {
    const socket = socketRef.current;
    if (!socket?.connected) return;
    if (joinedConversationsRef.current.has(conversationId)) {
      onJoined?.({ ok: true });
      return;
    }
    joinedConversationsRef.current.add(conversationId);
    socket.emit("conversation:join", { conversationId }, (ack: { ok: boolean; error?: string }) => {
      if (!ack.ok) joinedConversationsRef.current.delete(conversationId);
      onJoined?.(ack);
    });
  }, []);

  useEffect(() => {
    if (!authenticated) return;
    conversations.forEach((conversation) => joinConversation(conversation.id));
  }, [authenticated, conversations, joinConversation]);

  useEffect(() => {
    if (!authenticated) return;
    let active = true;
    setLoading(true);
    fetchConversations()
      .then(({ items }) => { if (active) setConversations(items); })
      .catch(async (error: unknown) => {
        if (!active) return;
        if (isOfflineError(error)) {
          const cached = await readActiveVault().catch(() => null);
          if (active && cached) {
            setConversations(cached.conversations);
            setNotes(cached.notes);
            if (cached.myNote) setMyNote(cached.myNote);
            return;
          }
        }
        if (active) onNotice(error instanceof Error ? error.message : "Could not load messages.");
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [authenticated, onNotice]);

  // Hydrate recent chats/notes/drafts immediately from the encrypted local vault.
  useEffect(() => {
    if (!authenticated) return;
    let active = true;
    void readActiveVault()
      .then((snapshot) => {
        if (!active || !snapshot) return;
        setConversations((current) => (current.length ? current : snapshot.conversations));
        setNotes((current) => (current.length ? current : snapshot.notes));
        if (snapshot.myNote) setMyNote((current) => current ?? snapshot.myNote);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [authenticated]);

  // Applying a `.vyzu` backup refreshes the inbox from the restored local vault.
  useEffect(() => {
    if (!authenticated) return;
    return subscribeVault((event) => {
      if (event.type !== "restored") return;
      const snapshot = event.snapshot;
      setConversations(snapshot.conversations);
      setNotes(snapshot.notes);
      setMyNote(snapshot.myNote);
      const activeId = activeConversationIdRef.current;
      if (activeId) setMessages(snapshot.messages[activeId] ?? []);
    });
  }, [authenticated]);

  useEffect(() => {
    if (!authenticated) {
      setIntegrations(null);
      setNotes([]);
      setMyNote(null);
      setGeneratedToken(null);
      setVerification(null);
      return;
    }
    let active = true;
    void refreshIntegrations();
    fetchNotes()
      .then(({ items }) => { if (active) setNotes(items); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [authenticated, refreshIntegrations]);

  const appendMessage = useCallback((message: InboxMessage) => {
    const conversationId = message.conversationId;
    if (!conversationId) return;
    void appendMirroredMessage(message).catch(() => undefined);
    const isActive = activeConversationIdRef.current === conversationId;
    if (isActive) {
      setMessages((items) => items.some((item) => item.id === message.id) ? items : [...items, message]);
    }
    setConversations((items) => {
      const existing = items.find((item) => item.id === conversationId);
      if (!existing) return items;
      const own = message.senderId === user?.id;
      const nextUnread = isActive ? 0 : own ? (existing.unreadCount ?? 0) : (existing.unreadCount ?? 0) + 1;
      const updated: ConversationSummary = {
        ...existing,
        messages: [message],
        updatedAt: message.createdAt,
        unreadCount: nextUnread
      };
      return [updated, ...items.filter((item) => item.id !== conversationId)];
    });
  }, [user?.id]);

  useEffect(() => {
    if (!authenticated) return;
    const token = getStoredAccessToken();
    if (!token) return;
    const socket = io(getApiOrigin(), { auth: { token }, transports: ["websocket", "polling"] });
    socketRef.current = socket;
    socket.on("connect", () => {
      joinedConversationsRef.current.clear();
      conversationsRef.current.forEach((conversation) => joinConversation(conversation.id));
      const activeId = activeConversationIdRef.current;
      if (activeId) {
        joinConversation(activeId, (ack) => {
          if (ack.ok) socket.emit("conversation:read", { conversationId: activeId });
        });
      }
    });
    socket.on("message:new", (message: InboxMessage) => {
      if (!message?.id || !message.conversationId) return;
      const isActive = activeConversationIdRef.current === message.conversationId;
      if (isActive) socket.emit("conversation:read", { conversationId: message.conversationId });
      appendMessage(message);
      if (!conversationsRef.current.some((item) => item.id === message.conversationId)) {
        void loadConversations();
      }
    });
    socket.on("conversation:new", (conversation: ConversationSummary) => {
      if (!conversation?.id) return;
      const incomingMessages = Array.isArray(conversation.messages) ? conversation.messages : [];
      setConversations((items) => {
        const existing = items.find((item) => item.id === conversation.id);
        if (!existing) return [conversation, ...items];
        const merged: ConversationSummary = {
          ...existing,
          ...conversation,
          messages: incomingMessages.length ? incomingMessages : existing.messages,
          unreadCount: Math.max(existing.unreadCount ?? 0, conversation.unreadCount ?? 0)
        };
        return [merged, ...items.filter((item) => item.id !== conversation.id)];
      });
      setActiveConversation((current) => current && current.id === conversation.id
        ? { ...current, ...conversation, messages: incomingMessages.length ? incomingMessages : current.messages }
        : current);
    });
    socket.on("conversation:accepted", (conversation: ConversationSummary) => {
      if (!conversation?.id) return;
      setConversations((items) => items.map((item) => item.id === conversation.id
        ? { ...item, ...conversation, messages: item.messages, unreadCount: item.unreadCount ?? 0 }
        : item));
      setActiveConversation((current) => current && current.id === conversation.id
        ? { ...current, requestState: "ACCEPTED" as const }
        : current);
    });
    socket.on("conversation:typing", (event: { conversationId: string; userId: string; isTyping: boolean }) => {
      if (event.conversationId !== activeConversationIdRef.current || event.userId === user?.id) return;
      setTyping(event.isTyping);
      if (typingClearRef.current) clearTimeout(typingClearRef.current);
      if (event.isTyping) typingClearRef.current = setTimeout(() => setTyping(false), 2500);
    });
    socket.on("conversation:read", (event: { conversationId: string; userId: string; readAt: string }) => {
      if (event.conversationId === activeConversationIdRef.current && event.userId !== user?.id) setPeerReadAt(event.readAt);
    });
    socket.on("message:reaction", (event: { conversationId: string; messageId: string; userId: string; emoji: string; action: "added" | "removed" }) => {
      if (event.conversationId !== activeConversationIdRef.current) return;
      setMessages((items) => items.map((message) => {
        if (message.id !== event.messageId) return message;
        const reactions = message.reactions ?? [];
        return {
          ...message,
          reactions: event.action === "added"
            ? [...reactions.filter((reaction) => reaction.userId !== event.userId || reaction.emoji !== event.emoji), { userId: event.userId, emoji: event.emoji }]
            : reactions.filter((reaction) => reaction.userId !== event.userId || reaction.emoji !== event.emoji)
        };
      }));
    });
    socket.on("connect_error", (error: Error) => onNotice(`Live inbox unavailable: ${error.message}. Messages will still send over HTTPS.`));
    return () => {
      if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
      if (typingClearRef.current) clearTimeout(typingClearRef.current);
      joinedConversationsRef.current.clear();
      socket.disconnect();
      socketRef.current = null;
    };
  }, [appendMessage, authenticated, joinConversation, loadConversations, onNotice, user?.id]);

  useEffect(() => {
    if (!authenticated || !activeConversationId) return;
    let active = true;
    setMessages([]);
    // Show locally mirrored messages/draft instantly; live fetch replaces them when possible.
    void readActiveVault()
      .then((cached) => {
        if (!active || !cached) return;
        const mirrored = cached.messages[activeConversationId];
        if (mirrored?.length) setMessages(mirrored);
        else {
          const preview = conversationsRef.current.find((item) => item.id === activeConversationId)?.messages;
          if (preview?.length) setMessages(preview);
        }
        const draft = cached.drafts[activeConversationId];
        if (draft !== undefined) setDraftMessage(draft);
      })
      .catch(() => undefined);
    fetchMessages(activeConversationId)
      .then(({ items }) => { if (active) setMessages(items); })
      .catch((error: unknown) => {
        if (active && !isOfflineError(error)) {
          onNotice(error instanceof Error ? error.message : "Could not load conversation.");
        }
      });
    const otherMember = conversationsRef.current.find((item) => item.id === activeConversationId)?.members.find((member) => member.userId !== user?.id);
    setPeerReadAt(otherMember?.lastReadAt ?? null);
    setTyping(false);
    setReactionTarget(null);
    setActiveTopic(null);
    joinConversation(activeConversationId, (ack) => {
      if (!ack.ok) {
        onNotice(ack.error ?? "Could not join this conversation.");
        return;
      }
      socketRef.current?.emit("conversation:read", { conversationId: activeConversationId });
    });
    return () => {
      active = false;
      if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
      if (localTypingConversationRef.current === activeConversationId) localTypingConversationRef.current = null;
      socketRef.current?.emit("conversation:typing", { conversationId: activeConversationId, isTyping: false });
    };
  }, [activeConversationId, authenticated, joinConversation, onNotice, user?.id]);

  // E2EE identity: generate/publish this browser's public key once signed in.
  useEffect(() => {
    if (!authenticated || !user?.id) return;
    void ensureE2eeIdentity(user.id, user.e2eePublicKey ?? null);
  }, [authenticated, user?.e2eePublicKey, user?.id]);

  // Decrypt E2EE 1:1 payloads locally using the sender's published public key.
  useEffect(() => {
    if (!user?.id || !activeConversation || conversationSourceOf(activeConversation) !== "vyzu") return;
    const pending = messages.filter((message) => isE2eePayload(message.body) && !(message.id in decrypted));
    if (!pending.length) return;
    let active = true;
    void (async () => {
      const updates: Record<string, string> = {};
      for (const message of pending) {
        const senderKey = activeConversation.members.find((member) => member.userId === message.senderId)?.user.e2eePublicKey;
        if (!senderKey || !message.body) continue;
        const plain = await decryptDirectMessage(user!.id, message.body, senderKey);
        if (plain !== null) updates[message.id] = plain;
      }
      if (active && Object.keys(updates).length) setDecrypted((current) => ({ ...current, ...updates }));
    })();
    return () => { active = false; };
  }, [activeConversation, decrypted, messages, user?.id]);

  useEffect(() => () => {
    stopDictationRef.current?.();
    stopDictationRef.current = null;
  }, []);

  const toggleDictation = () => {
    if (dictating) {
      stopDictationRef.current?.();
      stopDictationRef.current = null;
      setDictating(false);
      return;
    }
    if (!isSpeechSupported()) {
      onNotice("Voice typing needs a browser with the Web Speech API (Chrome, Edge or Safari).");
      return;
    }
    const stop = startDictation(speechLang.id, {
      onFinal: (text) => {
        setDraftMessage((current) => `${current}${current && !/\s$/.test(current) ? " " : ""}${text}`);
      },
      onEnd: (error) => {
        stopDictationRef.current = null;
        setDictating(false);
        if (error) onNotice(error);
      }
    });
    if (stop) {
      stopDictationRef.current = stop;
      setDictating(true);
      onNotice(`Dictating in ${speechLang.label} — processed by your browser, never uploaded to Vyzu.`);
    }
  };

  const summarizeUnread = async () => {
    setSummarizing(true);
    try {
      const unread = conversations.filter((item) => !isIncomingRequest(item, user?.id) && (item.unreadCount ?? 0) > 0);
      const pool = unread.length ? unread : conversations.filter((item) => !isIncomingRequest(item, user?.id));
      const texts: string[] = [];
      if (activeConversation) {
        for (const message of messages.slice(-10)) {
          const text = message.body ? (decrypted[message.id] ?? (isE2eePayload(message.body) ? null : message.body)) : null;
          if (text) texts.push(text);
        }
      }
      for (const item of pool.slice(0, 10)) {
        for (const message of item.messages) {
          if (message.body && !isE2eePayload(message.body)) texts.push(message.body);
        }
      }
      if (!texts.length) {
        for (const item of pool.slice(0, 6)) {
          if (item.id.startsWith("rc_") || item.id.startsWith("sig_")) continue;
          try {
            const { items } = await fetchMessages(item.id);
            for (const message of items.slice(-6)) {
              if (message.body && !isE2eePayload(message.body)) texts.push(message.body);
            }
          } catch {
            // Skip conversations we cannot read.
          }
        }
      }
      if (!texts.length) {
        setSummaryEngine("on-device");
        setSummaryLines(["Nothing unread to summarize — your inbox is calm and caught up. ✨"]);
        return;
      }
      const { lines, engine } = await summarizeWithLocalModel({ texts, localModelUrl: prefs.localModelUrl, maxSentences: 4 });
      setSummaryEngine(engine);
      setSummaryLines(lines.length ? lines.map((line) => line.text) : ["Nothing notable to highlight yet."]);
    } finally {
      setSummarizing(false);
    }
  };

  const respondToRequest = async (conversation: ConversationSummary, action: "accept" | "block") => {
    if (requestActionBusy) return;
    setRequestActionBusy(conversation.id);
    try {
      if (action === "accept") {
        const { conversation: updated } = await acceptConversationRequest(conversation.id);
        setConversations((items) => items.map((item) => item.id === conversation.id
          ? { ...item, ...updated, messages: item.messages, unreadCount: 0 }
          : item));
        setActiveConversation((current) => current && current.id === conversation.id ? { ...current, requestState: "ACCEPTED" } : current);
        onNotice(`Accepted — you can reply to ${conversationTitle(updated, user?.id)} now.`);
        if (sourceFilter === "requests") setSourceFilter("all");
      } else {
        await blockConversationRequest(conversation.id);
        setConversations((items) => items.filter((item) => item.id !== conversation.id));
        onNotice("Blocked. They can’t message you again.");
      }
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "Could not update this message request.");
    } finally {
      setRequestActionBusy(null);
    }
  };

  const openConversation = (conversation: ConversationSummary) => {
    setReactionTarget(null);
    setTyping(false);
    setDraftMessage("");
    setConversations((items) => items.map((item) => item.id === conversation.id ? { ...item, unreadCount: 0 } : item));
    if (!authenticated) {
      setMessages(conversation.messages.map((message) => ({ ...message, source: "vyzu" as const })));
      setActiveConversation({ ...conversation, unreadCount: 0 });
      return;
    }
    activeConversationIdRef.current = conversation.id;
    setActiveConversation({ ...conversation, unreadCount: 0 });
    socketRef.current?.emit("conversation:read", { conversationId: conversation.id });
  };

  const send = () => {
    const body = draftMessage.trim();
    const conversationId = activeConversationIdRef.current;
    if (!body || !conversationId || sending) return;
    if (!authenticated) {
      onSignIn();
      return;
    }
    setDraftMessage("");
    if (conversationId) void mirrorDraft(conversationId, "").catch(() => undefined);
    setSending(true);
    if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
    localTypingConversationRef.current = null;
    const socket = socketRef.current;
    if (socket?.connected) socket.emit("conversation:typing", { conversationId, isTyping: false });

    const fail = (message: string) => {
      setDraftMessage((current) => current || body);
      setSending(false);
      onNotice(message);
    };

    const source = sourceOfConversationId(conversationId);
    const conversation = conversationsRef.current.find((item) => item.id === conversationId) ?? activeConversation;
    const topic = source === "vyzu" && conversation?.kind === "GROUP" ? activeTopic : null;
    const sendMode = prefs.sendMode;
    const silence = sendMode === "silent";

    const deliver = async () => {
      let wireBody = body;
      // Client-side E2EE for 1:1 Vyzu chats when the peer has published a key.
      if (source === "vyzu" && conversation?.kind === "DIRECT" && user?.id && e2eeSupported()) {
        const peerKey = conversation.members.find((member) => member.userId !== user.id)?.user.e2eePublicKey;
        if (peerKey) {
          const encrypted = await encryptDirectMessage(user.id, body, peerKey).catch(() => null);
          if (encrypted) {
            wireBody = encrypted;
            setDecrypted((current) => ({ ...current, [`pending:${body}`]: body }));
          }
        }
      }

      // Rocket.Chat / Signal messages, and any message when the socket is down, go through the HTTP API.
      const deliverViaHttp = async () => {
        try {
          const { message } = await sendMessage(conversationId, wireBody, { topic, silent: silence });
          if (isE2eePayload(message.body)) setDecrypted((current) => ({ ...current, [message.id]: body }));
          appendMessage(message);
        } catch (error) {
          fail(error instanceof Error ? error.message : "Could not send message.");
        } finally {
          setSending(false);
        }
      };

      if (source !== "vyzu") {
        await deliverViaHttp();
        return;
      }
      const live = socketRef.current;
      if (!live?.connected) {
        await deliverViaHttp();
        return;
      }
      live.timeout(10_000).emit(
        "message:send",
        { conversationId, body: wireBody, ...(topic ? { topic } : {}), ...(silence ? { silent: true } : {}) },
        (timeoutError: Error | null, ack: SocketAck<InboxMessage>) => {
          if (timeoutError || !ack?.ok || !ack.message) {
            void deliverViaHttp();
            return;
          }
          if (isE2eePayload(ack.message.body)) setDecrypted((current) => ({ ...current, [ack.message!.id]: body }));
          appendMessage(ack.message);
          setSending(false);
        }
      );
    };

    if (sendMode === "schedule") {
      setSending(false);
      onNotice(`Scheduled — sending in ${Math.round(SCHEDULE_DELAY_MS / 1000)} seconds. Switch to Normal Send to send instantly.`);
      setTimeout(() => { void deliver(); }, SCHEDULE_DELAY_MS);
      return;
    }
    void deliver();
  };

  const changeDraft = (text: string) => {
    setDraftMessage(text);
    const conversationId = activeConversation?.id;
    if (conversationId) void mirrorDraft(conversationId, text).catch(() => undefined);
    const socket = socketRef.current;
    if (!conversationId || !socket?.connected) return;
    if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
    if (text.trim()) {
      if (localTypingConversationRef.current !== conversationId) {
        socket.emit("conversation:typing", { conversationId, isTyping: true });
        localTypingConversationRef.current = conversationId;
      }
      typingTimerRef.current = setTimeout(() => {
        socket.emit("conversation:typing", { conversationId, isTyping: false });
        if (localTypingConversationRef.current === conversationId) localTypingConversationRef.current = null;
      }, 1200);
    } else if (localTypingConversationRef.current === conversationId) {
      socket.emit("conversation:typing", { conversationId, isTyping: false });
      localTypingConversationRef.current = null;
    }
  };

  const reactToMessage = (messageId: string, emoji: string) => {
    if (!activeConversation) return;
    const socket = socketRef.current;
    if (!socket?.connected) {
      onNotice("Reactions need a live connection. Try again in a moment.");
      return;
    }
    socket.emit("message:react", {
      conversationId: activeConversation.id,
      messageId,
      emoji
    }, (ack: { ok: boolean; error?: string }) => {
      if (!ack.ok) onNotice(ack.error ?? "Could not react to message.");
    });
    setReactionTarget(null);
  };

  const startNewChat = async () => {
    if (!selectedUsers.length) return;
    setCreatingChat(true);
    try {
      const { conversation } = await createConversation({
        participantIds: selectedUsers.map((candidate) => candidate.id),
        ...(selectedUsers.length > 1 && groupTitle.trim() ? { title: groupTitle.trim() } : {}),
        vanishMode
      });
      const normalized: ConversationSummary = { ...conversation, messages: conversation.messages ?? [] };
      setConversations((items) => [normalized, ...items.filter((item) => item.id !== normalized.id)]);
      setActiveConversation(normalized);
      setMessages([]);
      activeConversationIdRef.current = normalized.id;
      setDraftMessage("");
      setNewChatOpen(false);
      setSelectedUsers([]);
      setGroupTitle("");
      setNewChatQuery("");
      setVanishMode(false);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "Could not start this conversation.");
    } finally {
      setCreatingChat(false);
    }
  };

  const saveNote = async () => {
    if (!noteDraft.trim()) return;
    setNoteBusy(true);
    try {
      await createNote(noteDraft.trim());
      setMyNote(noteDraft.trim());
      void mirrorMyNote(noteDraft.trim()).catch(() => undefined);
      onNotice("Your note is up for 24 hours ✨");
      setNoteDraft("");
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "Could not save your note.");
    } finally {
      setNoteBusy(false);
    }
  };

  const refreshAll = async () => {
    if (!authenticated) return;
    setRefreshing(true);
    try {
      await Promise.allSettled([
        loadConversations(),
        refreshIntegrations(),
        fetchNotes().then(({ items }) => setNotes(items))
      ]);
    } finally {
      setRefreshing(false);
    }
  };

  const syncNow = async () => {
    if (!integrations?.viewerIsOwner || syncing) return;
    setSyncing(true);
    try {
      const result = await syncInboxIntegrations();
      setIntegrations(result.overview);
      if (!result.rocketchat && !result.signal) {
        onNotice("Connect Rocket.Chat or Signal first — add their settings to the API .env and restart the API.");
        return;
      }
      const parts: string[] = [];
      if (result.rocketchat) {
        parts.push(result.rocketchat.ok
          ? `Rocket.Chat synced${typeof result.rocketchat.newMessages === "number" ? ` · ${result.rocketchat.newMessages} new` : ""}`
          : `Rocket.Chat: ${result.rocketchat.error ?? "sync failed"}`);
      }
      if (result.signal) {
        parts.push(result.signal.ok ? "Signal groups refreshed" : `Signal: ${result.signal.error ?? "sync failed"}`);
      }
      onNotice(parts.join(" · "));
      void loadConversations();
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "Could not sync connected accounts.");
    } finally {
      setSyncing(false);
    }
  };

  const createToken = async () => {
    const name = tokenName.trim();
    if (!name || tokenBusy) return;
    setTokenBusy(true);
    try {
      const token = await generateRocketChatPersonalToken(name, twoFactorCode);
      setGeneratedToken(token);
      setVerification(null);
      onNotice(token.persisted
        ? `Personal access token verified${token.username ? ` for @${token.username}` : ""} and saved to .env — syncing is live without a restart.`
        : "Personal access token generated. Add it to the API .env as ROCKETCHAT_AUTH_TOKEN (with ROCKETCHAT_USER_ID) and restart the API.");
      if (token.persisted) {
        await refreshIntegrations();
        void loadConversations();
      }
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "Could not generate a personal access token.");
    } finally {
      setTokenBusy(false);
    }
  };

  const activateManualToken = async () => {
    const authToken = manualToken.trim();
    const userId = manualUserId.trim();
    if (!authToken || !userId || applyingToken) return;
    setApplyingToken(true);
    try {
      const applied = await applyRocketChatToken(authToken, userId);
      setManualToken("");
      setManualUserId("");
      setVerification(null);
      onNotice(applied.persisted
        ? `Rocket.Chat token verified${applied.username ? ` for @${applied.username}` : ""} and saved to .env — syncing is live without a restart.`
        : `Rocket.Chat token verified${applied.username ? ` for @${applied.username}` : ""}.`);
      await refreshIntegrations();
      void loadConversations();
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "Could not activate that Rocket.Chat token.");
    } finally {
      setApplyingToken(false);
    }
  };

  const verifyConnections = async () => {
    if (!integrations?.viewerIsOwner || verifying) return;
    setVerifying(true);
    try {
      const result = await verifyInboxIntegrations();
      setVerification(result);
      setIntegrations(result.overview);
      const rocketchatSummary = result.rocketchat.ok
        ? `Rocket.Chat verified${result.rocketchat.username ? ` as @${result.rocketchat.username}` : ""}`
        : `Rocket.Chat: ${result.rocketchat.error ?? "verification failed"}`;
      const signalSummary = result.signal.ok
        ? "Signal verified"
        : `Signal: ${result.signal.error ?? "verification failed"}`;
      onNotice(`${rocketchatSummary} · ${signalSummary}`);
      if (result.rocketchat.ok || result.signal.ok) void loadConversations();
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "Could not verify connected accounts.");
    } finally {
      setVerifying(false);
    }
  };

  useEffect(() => {
    const query = newChatQuery.trim();
    if (!newChatOpen || query.length < 2) {
      setSearchResults([]);
      setSearchingUsers(false);
      return;
    }
    let active = true;
    const timer = setTimeout(() => {
      setSearchingUsers(true);
      searchMentionCandidates(query)
        .then(({ items }) => { if (active) setSearchResults(items.filter((candidate) => candidate.id !== user?.id)); })
        .catch((error: unknown) => { if (active) onNotice(error instanceof Error ? error.message : "Could not search people."); })
        .finally(() => { if (active) setSearchingUsers(false); });
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [newChatOpen, newChatQuery, onNotice, user?.id]);

  if (mode === "profile") {
    return (
      <ProfileStudio
        user={user}
        authenticated={authenticated}
        onBack={() => setMode("inbox")}
        onNotice={onNotice}
        onSignOut={onSignOut}
        onSignIn={onSignIn}
      />
    );
  }

  const renderThread = () => {
    if (!activeConversation) return null;
    const source = conversationSourceOf(activeConversation);
    const theme = sourceTheme[source];
    const title = conversationTitle(activeConversation, user?.id);
    const otherMember = activeConversation.members.find((member) => member.userId !== user?.id);
    const avatarUrl = otherMember?.user.avatarUrl ?? null;
    const presence = typing
      ? "typing…"
      : source === "signal"
        ? "Signal · end-to-end encrypted"
        : source === "rocketchat"
          ? "Rocket.Chat · synced messages"
          : activeConversation.requestState === "PENDING"
            ? activeConversation.createdById === user?.id
              ? "Message request sent · awaiting acceptance"
              : "Message request · accept to reply"
          : activeConversation.vanishMode
            ? "Disappearing messages · 24 hours"
            : activeConversation.kind === "GROUP"
              ? `${activeConversation.members.length} members · Vyzu chat`
              : source === "vyzu" && otherMember?.user.e2eePublicKey
                ? "Vyzu chat · end-to-end encrypted"
                : "Vyzu chat · online";
    const isGroupVyzu = source === "vyzu" && activeConversation.kind === "GROUP";
    const visibleMessages = activeTopic ? messages.filter((message) => message.topic === activeTopic) : messages;
    const e2eeActive = source === "vyzu" && activeConversation.kind === "DIRECT" && Boolean(otherMember?.user.e2eePublicKey);
    return (
      <KeyboardAvoidingView style={[styles.root, { maxWidth: isSplit ? undefined : maxWidth, alignSelf: "center", width: "100%" }]} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <View style={styles.threadHeader}>
          <Pressable onPress={() => { setActiveConversation(null); setReactionTarget(null); }} style={styles.backButton} accessibilityLabel="Back to conversations">
            <Ionicons name="arrow-back" size={18} color={colors.text} />
          </Pressable>
          <SourceAvatar title={title} source={source} size={38} avatarUrl={avatarUrl} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <View style={styles.threadTitleRow}>
              <Text numberOfLines={1} style={styles.threadName}>{title}</Text>
              <View style={[styles.threadSourceTag, { backgroundColor: `${theme.color}22` }]}>
                <Ionicons name={theme.icon} size={9} color={theme.color} />
                <Text style={[styles.threadSourceText, { color: theme.color }]}>{theme.label}</Text>
              </View>
            </View>
            <Text numberOfLines={1} style={[styles.threadPresence, typing && styles.threadTyping]}>{presence}</Text>
          </View>
          <Pressable
            onPress={() => onNotice(source === "vyzu" ? "Chat settings are coming soon." : `${theme.label} threads mirror your linked account.`)}
            accessibilityLabel="Conversation options"
            hitSlop={8}
          >
            <Ionicons name="ellipsis-horizontal" size={20} color={colors.textMuted} />
          </Pressable>
        </View>

        {isGroupVyzu ? (
          <View style={styles.topicBar}>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.topicRail}>
              <Pressable onPress={() => setActiveTopic(null)} style={[styles.topicChip, activeTopic === null && styles.topicChipActive]}>
                <Text style={[styles.topicChipText, activeTopic === null && styles.topicChipTextActive]}>All topics</Text>
              </Pressable>
              {GROUP_TOPICS.map((topic) => {
                const active = activeTopic === topic;
                const count = messages.filter((message) => message.topic === topic).length;
                return (
                  <Pressable key={topic} onPress={() => setActiveTopic(active ? null : topic)} style={[styles.topicChip, active && styles.topicChipActive]}>
                    <Text style={[styles.topicChipText, active && styles.topicChipTextActive]}>#{topic}{count ? ` · ${count}` : ""}</Text>
                  </Pressable>
                );
              })}
            </ScrollView>
            <Text style={styles.topicHint}>{activeTopic ? `Showing #${activeTopic} · new messages are tagged #${activeTopic}` : "Pick a topic to tag your next message"}</Text>
          </View>
        ) : null}

        <ScrollView
          ref={threadScrollRef}
          style={[styles.threadScroll, webVerticalScrollStyle]}
          contentContainerStyle={styles.messageList}
          showsVerticalScrollIndicator
          onContentSizeChange={() => threadScrollRef.current?.scrollToEnd({ animated: false })}
        >
          {!visibleMessages.length ? (
            <View style={styles.threadEmpty}>
              <View style={[styles.threadEmptyIcon, { backgroundColor: `${theme.color}22` }]}>
                <Ionicons name={theme.icon} size={20} color={theme.color} />
              </View>
              <Text style={styles.emptyTitle}>{authenticated ? (activeTopic ? `No #${activeTopic} messages yet` : "No messages yet") : "A little preview"}</Text>
              <Text style={styles.emptyCopy}>
                {!authenticated
                  ? "Sign in to load real conversations."
                  : source === "vyzu"
                    ? (isGroupVyzu && activeTopic ? `Say something in #${activeTopic} — it will be tagged for this thread.` : "Say hi — your first message starts the thread.")
                    : `Replies go out through ${theme.label}.`}
              </Text>
            </View>
          ) : null}
          {visibleMessages.map((message, index) => {
            const own = message.senderId === user?.id;
            const day = dayLabel(message.createdAt);
            const previousDay = index > 0 ? dayLabel(visibleMessages[index - 1]!.createdAt) : null;
            const read = own && Boolean(peerReadAt) && new Date(peerReadAt as string).getTime() >= new Date(message.createdAt).getTime();
            const reactionEmojis = [...new Set((message.reactions ?? []).map((reaction) => reaction.emoji))];
            const messageSource = messageSourceOf(message);
            const memberSender = activeConversation.members.find((member) => member.userId === message.senderId)?.user;
            const senderName = message.sender?.displayName ?? memberSender?.displayName ?? "Someone";
            return (
              <View key={message.id}>
                {day !== previousDay ? (
                  <View style={styles.chatDay}><Text style={styles.chatDayText}>{day}</Text></View>
                ) : null}
                <Pressable
                  onLongPress={() => setReactionTarget(message.id)}
                  delayLongPress={300}
                  style={[styles.messageBubble, own ? styles.messageOwn : styles.messageOther]}
                >
                  {!own && (activeConversation.kind === "GROUP" || source !== "vyzu") ? (
                    <Text style={[styles.messageSender, { color: sourceTheme[messageSource].color }]}>
                      {senderName}{messageSource !== source ? ` · via ${sourceTheme[messageSource].label}` : ""}
                    </Text>
                  ) : null}
                  {message.topic ? (
                    <View style={styles.messageTopicTag}><Text style={styles.messageTopicText}>#{message.topic}</Text></View>
                  ) : null}
                  {(() => {
                    const raw = message.body ?? "";
                    const plain = decrypted[message.id] ?? (isE2eePayload(raw) ? null : raw);
                    return (
                      <Text style={[styles.messageText, { fontSize: prefs.fontSize, lineHeight: Math.round(prefs.fontSize * 1.45) }]}>
                        {plain ?? "🔒 Encrypted message — decrypting on this device…"}
                      </Text>
                    );
                  })()}
                  <View style={styles.messageMetaRow}>
                    <Text style={[styles.messageTime, own && { color: "rgba(255,255,255,0.68)" }]}>
                      {formatMessageTime(message.createdAt)}{own ? (read ? " · Seen" : " · Sent") : ""}
                    </Text>
                    <Pressable onPress={() => setReactionTarget(message.id)} accessibilityLabel="React to message" hitSlop={6}>
                      <Ionicons name="happy-outline" size={13} color={own ? "rgba(255,255,255,0.8)" : colors.textMuted} />
                    </Pressable>
                  </View>
                  {reactionEmojis.length ? (
                    <View style={styles.reactionRow}>
                      {reactionEmojis.map((emoji) => {
                        const count = message.reactions?.filter((reaction) => reaction.emoji === emoji).length ?? 0;
                        const mine = message.reactions?.some((reaction) => reaction.emoji === emoji && reaction.userId === user?.id);
                        return (
                          <Pressable key={emoji} onPress={() => reactToMessage(message.id, emoji)} style={[styles.reactionChip, mine && styles.reactionChipMine]}>
                            <Text style={styles.reactionChipText}>{emoji}{count > 1 ? ` ${count}` : ""}</Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  ) : null}
                </Pressable>
              </View>
            );
          })}
        </ScrollView>

        {reactionTarget ? (
          <View style={styles.reactionPicker}>
            {chatReactions.map((emoji) => (
              <Pressable key={emoji} onPress={() => reactToMessage(reactionTarget, emoji)} style={styles.reactionOption}>
                <Text style={styles.reactionEmoji}>{emoji}</Text>
              </Pressable>
            ))}
          </View>
        ) : null}

        {source === "vyzu" ? (
          <View style={styles.composerMeta}>
            <Pressable
              onPress={toggleDictation}
              style={[styles.metaChip, dictating && styles.metaChipActive]}
              accessibilityLabel={dictating ? "Stop voice dictation" : "Start voice dictation"}
            >
              <Ionicons name={dictating ? "mic" : "mic-outline"} size={13} color={dictating ? colors.rose : colors.textMuted} />
              <Text style={[styles.metaChipText, dictating && { color: colors.rose }]}>
                {dictating ? "Listening…" : `Dictate · ${speechLang.short}`}
              </Text>
            </Pressable>
            <Pressable
              onPress={() => { setSpeechIdx((value) => (value + 1) % SPEECH_LANGS.length); onNotice("Voice language switched. Dictation uses your browser's speech engine — no audio is sent to Vyzu."); }}
              style={styles.metaChip}
              accessibilityLabel="Cycle dictation language"
            >
              <Ionicons name="language-outline" size={13} color={colors.textMuted} />
              <Text style={styles.metaChipText}>{speechLang.label}</Text>
            </Pressable>
            <Text style={styles.composerPrivacy}>{e2eeActive ? "Encrypted in your browser · on-device/browser speech only" : "Voice typing is processed by your browser"}</Text>
          </View>
        ) : null}

        <View style={styles.composer}>
          <Pressable onPress={() => onNotice("Photo messages are coming soon.")} accessibilityLabel="Add an attachment">
            <Ionicons name="add-circle-outline" size={24} color={theme.color} />
          </Pressable>
          <TextInput
            value={draftMessage}
            onChangeText={changeDraft}
            onSubmitEditing={send}
            placeholder={authenticated ? theme.placeholder : "Sign in to reply…"}
            placeholderTextColor={colors.textQuiet}
            style={styles.messageInput}
            returnKeyType="send"
          />
          <Pressable
            onPress={send}
            disabled={!draftMessage.trim() || sending}
            accessibilityLabel="Send message"
            style={[styles.sendButton, { backgroundColor: source === "vyzu" ? colors.violet : theme.color }, (!draftMessage.trim() || sending) && styles.sendDisabled]}
          >
            <Ionicons name="arrow-up" size={17} color="#FFFFFF" />
          </Pressable>
        </View>
      </KeyboardAvoidingView>
    );
  };
  if (activeConversation && !isSplit) return renderThread();

  const inboxQuery = searchText.trim().toLowerCase();
  const incomingRequests = conversations.filter((conversation) => isIncomingRequest(conversation, user?.id));
  const inboxPool = conversations.filter((conversation) => !isIncomingRequest(conversation, user?.id));
  const matchesQuery = (conversation: ConversationSummary) => {
    if (!inboxQuery) return true;
    const names = conversation.members.map((member) => `${member.user.displayName} ${member.user.username}`).join(" ");
    const preview = conversation.messages[0];
    const previewText = preview ? `${preview.sender?.displayName ?? ""} ${preview.body ?? ""}` : "";
    return `${conversation.title ?? ""} ${names} ${previewText}`.toLowerCase().includes(inboxQuery);
  };
  const filteredConversations = sourceFilter === "requests"
    ? incomingRequests.filter(matchesQuery)
    : inboxPool.filter((conversation) => {
        const source = conversationSourceOf(conversation);
        if (sourceFilter === "unread" && (conversation.unreadCount ?? 0) <= 0) return false;
        if (sourceFilter !== "all" && sourceFilter !== "unread" && source !== sourceFilter) return false;
        return matchesQuery(conversation);
      });

  const filterTabs: Array<{ key: SourceFilter; label: string; count: number; color: string; icon?: IoniconName }> = [
    { key: "all", label: "All", count: inboxPool.length, color: colors.violetLight },
    { key: "unread", label: "Unread", count: inboxPool.filter((item) => (item.unreadCount ?? 0) > 0).length, color: colors.cyan },
    { key: "requests", label: "Requests", count: incomingRequests.length, color: colors.amber, icon: "shield-checkmark-outline" as IoniconName },
    { key: "vyzu", label: "Vyzu", count: inboxPool.filter((item) => conversationSourceOf(item) === "vyzu").length, color: sourceTheme.vyzu.color, icon: sourceTheme.vyzu.icon },
    { key: "rocketchat", label: "Rocket.Chat", count: inboxPool.filter((item) => conversationSourceOf(item) === "rocketchat").length, color: sourceTheme.rocketchat.color, icon: sourceTheme.rocketchat.icon },
    { key: "signal", label: "Signal", count: inboxPool.filter((item) => conversationSourceOf(item) === "signal").length, color: sourceTheme.signal.color, icon: sourceTheme.signal.icon }
  ];

  return (
    <View style={[styles.root, isSplit && styles.splitRoot]}>
      <View style={isSplit ? styles.splitList : styles.splitListFull}>
      <ScrollView
        style={[styles.root, webVerticalScrollStyle]}
        contentContainerStyle={[styles.content, { maxWidth: isSplit ? 430 : maxWidth, paddingHorizontal: Math.max(10, Math.min(spacing.md, width * 0.04)) }]}
        showsVerticalScrollIndicator
        refreshControl={authenticated ? <RefreshControl refreshing={refreshing} onRefresh={() => void refreshAll()} tintColor={colors.violetLight} /> : undefined}
      >
        <View style={styles.inboxHeader}>
          <View>
            <Text style={styles.overline}>CLOSER, EVEN FROM HERE</Text>
            <Text style={styles.pageTitle}>Inbox <Text style={{ color: colors.cyan }}>✳</Text></Text>
          </View>
          <View style={styles.headerActions}>
            {!prefs.hiddenTabs.ai ? (
              <Pressable
                onPress={() => {
                  if (!prefs.aiEnabled) {
                    updatePrefs({ aiEnabled: true });
                    onNotice("AI Helper enabled — runs on your device, nothing sent to paid APIs.");
                  }
                  setAiOpen(true);
                }}
                style={[styles.aiPill, prefs.aiEnabled && styles.aiPillOn]}
                accessibilityLabel="Open AI Helper to summarize unread messages"
              >
                <Ionicons name="sparkles-outline" size={13} color={prefs.aiEnabled ? colors.cyan : colors.textMuted} />
                <Text style={[styles.aiPillText, prefs.aiEnabled && { color: colors.cyan }]}>AI Helper</Text>
              </Pressable>
            ) : null}
            <Pressable
              onPress={() => authenticated ? setNewChatOpen(true) : onNotice("Sign in to start a conversation.")}
              style={styles.headerIconButton}
              accessibilityLabel="New chat"
            >
              <Ionicons name="create-outline" size={19} color={colors.text} />
            </Pressable>
            <Pressable onPress={() => setMode("profile")} style={styles.profileShortcut} accessibilityLabel="Open profile">
              <Avatar initials={user?.displayName?.slice(0, 1) ?? "Y"} colors={["#7C3AED", "#06B6D4"]} size={38} />
            </Pressable>
          </View>
        </View>

        <View style={styles.modeRail}>
          <Pressable onPress={() => setMode("inbox")} style={[styles.modeTab, styles.modeTabActive]}>
            <Ionicons name="chatbubbles-outline" size={14} color={colors.violetLight} />
            <Text style={styles.modeTabActiveText}>Messages</Text>
          </Pressable>
          <Pressable onPress={() => setMode("profile")} style={styles.modeTab}>
            <Ionicons name="person-outline" size={14} color={colors.textMuted} />
            <Text style={styles.modeTabText}>Profile & studio</Text>
          </Pressable>
        </View>

        {authenticated && integrations ? (
          <View style={styles.integrationStrip}>
            {([integrations.rocketchat, integrations.signal] as InboxIntegrationStatus[]).map((status) => {
              const theme = sourceTheme[status.id];
              return (
                <Pressable key={status.id} onPress={() => setSetupOpen(true)} style={styles.integrationChip} accessibilityLabel={`${status.label} status`}>
                  <Ionicons name={theme.icon} size={13} color={theme.color} />
                  <Text style={styles.integrationLabel}>{status.label}</Text>
                  <View style={[styles.statusDot, { backgroundColor: integrationTone(status) }]} />
                  <Text numberOfLines={1} style={styles.integrationState}>{integrationStateLabel(status)}</Text>
                </Pressable>
              );
            })}
            <Pressable onPress={() => setSetupOpen(true)} style={styles.integrationManage} accessibilityLabel="Manage connected inboxes">
              <Ionicons name="options-outline" size={15} color={colors.textMuted} />
            </Pressable>
          </View>
        ) : null}

        {!prefs.hiddenTabs.notes ? (
          <GlassSurface intensity={18} style={styles.noteSection}>
            <View style={styles.noteHeading}>
              <SectionHeading title="Notes" action="See all" onAction={() => onNotice(notes.length ? "Notes from your mutuals are here for 24 hours." : "Share a note — it stays up for 24 hours.")} />
              <Text style={styles.noteExpires}>24 HOURS</Text>
            </View>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.notesRail}>
              <Pressable onPress={() => authenticated ? undefined : onNotice("Sign in to share a note.")} style={styles.noteItem}>
                <View style={[styles.noteBubble, styles.noteBubbleOwn]}>
                  {myNote ? <Text numberOfLines={3} style={styles.noteBodySmall}>{myNote}</Text> : <Text style={styles.noteAdd}>＋</Text>}
                </View>
                <Text numberOfLines={1} style={styles.noteName}>Your note</Text>
              </Pressable>
              {notes.length ? notes.slice(0, 12).map((note) => (
                <Pressable key={note.id} onPress={() => onNotice(`${note.user.displayName}: ${note.body}`)} style={styles.noteItem}>
                  <View style={[styles.noteBubble, styles.noteBubbleReal]}>
                    <Text numberOfLines={3} style={styles.noteBodySmall}>{note.body}</Text>
                  </View>
                  <Text numberOfLines={1} style={styles.noteName}>{note.user.displayName.split(" ")[0]}</Text>
                </Pressable>
              )) : demoConversations.map((person, index) => (
                <Pressable
                  key={person.handle}
                  onPress={() => onNotice(`${person.name}’s note: ${index === 0 ? "making something new ✨" : "slow morning kind of day ☁️"}`)}
                  style={styles.noteItem}
                >
                  <View style={[styles.noteBubble, { backgroundColor: index === 0 ? "#27204A" : "#16313B" }]}>
                    <Text style={styles.noteEmoji}>{["✨", "🌿", "☁️"][index]}</Text>
                  </View>
                  <Text numberOfLines={1} style={styles.noteName}>{person.name.split(" ")[0]}</Text>
                </Pressable>
              ))}
            </ScrollView>
            {authenticated ? (
              <View style={styles.noteComposer}>
                <TextInput
                  value={noteDraft}
                  onChangeText={(text) => setNoteDraft(text.slice(0, 60))}
                  placeholder="Leave a little note…"
                  placeholderTextColor={colors.textQuiet}
                  style={styles.noteInput}
                  maxLength={60}
                />
                <Text style={styles.noteCounter}>{noteDraft.length}/60</Text>
                <Pressable onPress={() => void saveNote()} disabled={!noteDraft.trim() || noteBusy} style={styles.noteSend} accessibilityLabel="Post note">
                  <Ionicons name="arrow-up" size={15} color="#FFFFFF" />
                </Pressable>
              </View>
            ) : null}
          </GlassSurface>
        ) : null}

        <View style={styles.messageHeading}>
          <SectionHeading title="Conversations" action="New chat" onAction={() => authenticated ? setNewChatOpen(true) : onNotice("Sign in to start a conversation.")} />
          <Pressable
            onPress={() => { setSearchOpen((open) => !open); setSearchText(""); }}
            accessibilityLabel="Search conversations"
            hitSlop={8}
            style={styles.searchToggle}
          >
            <Ionicons name={searchOpen ? "close-outline" : "search-outline"} size={19} color={colors.textMuted} />
          </Pressable>
        </View>

        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.filterRail}>
          {filterTabs.map((tab) => {
            const active = sourceFilter === tab.key;
            return (
              <Pressable
                key={tab.key}
                onPress={() => setSourceFilter(tab.key)}
                style={[styles.filterChip, active && { backgroundColor: `${tab.color}1F`, borderColor: `${tab.color}66` }]}
              >
                {tab.icon ? <Ionicons name={tab.icon} size={12} color={active ? tab.color : colors.textMuted} /> : null}
                <Text style={[styles.filterChipText, active && { color: tab.color }]}>{tab.label}</Text>
                <View style={[styles.filterCount, active && { backgroundColor: `${tab.color}2E` }]}>
                  <Text style={[styles.filterCountText, active && { color: tab.color }]}>{tab.count}</Text>
                </View>
              </Pressable>
            );
          })}
        </ScrollView>

        {searchOpen && authenticated ? (
          <View style={styles.inboxSearch}>
            <Ionicons name="search-outline" size={16} color={colors.textQuiet} />
            <TextInput
              autoFocus
              value={searchText}
              onChangeText={setSearchText}
              placeholder="Search people, sources or messages"
              placeholderTextColor={colors.textQuiet}
              style={styles.inboxSearchInput}
            />
          </View>
        ) : null}

        {!authenticated ? (
          <GlassSurface intensity={16} style={styles.demoChats}>
            {demoConversations.map((item) => (
              <Pressable
                key={item.handle}
                onPress={() => openConversation({
                  id: item.handle,
                  title: item.name,
                  kind: item.handle.includes("people") ? "GROUP" : "DIRECT",
                  source: "vyzu",
                  members: [],
                  messages: [{ id: `${item.handle}-demo`, senderId: "demo", body: item.message, createdAt: new Date().toISOString(), kind: "TEXT" }]
                })}
                style={({ pressed }) => [styles.conversationRow, pressed && styles.conversationRowPressed]}
              >
                <View>
                  <SourceAvatar title={item.name} source="vyzu" size={50} />
                </View>
                <View style={styles.conversationCopy}>
                  <View style={styles.conversationTitleRow}>
                    <Text numberOfLines={1} style={styles.conversationName}>{item.name}</Text>
                    <Text style={styles.conversationTime}>{item.time}</Text>
                  </View>
                  <View style={styles.conversationPreviewRow}>
                    <Text numberOfLines={1} style={[styles.conversationMessage, item.unread && styles.conversationUnread]}>{item.message}</Text>
                    {item.unread ? <View style={styles.unreadBadge}><Text style={styles.unreadBadgeText}>1</Text></View> : null}
                  </View>
                </View>
              </Pressable>
            ))}
          </GlassSurface>
        ) : (
          <GlassSurface intensity={16} style={styles.demoChats}>
            {loading && !conversations.length ? (
              <Text style={styles.loadingText}>Finding your conversations…</Text>
            ) : filteredConversations.length ? filteredConversations.map((conversation) => {
              const source = conversationSourceOf(conversation);
              const theme = sourceTheme[source];
              const title = conversationTitle(conversation, user?.id);
              const other = conversation.members.find((member) => member.userId !== user?.id);
              const preview = conversation.messages[0];
              const unreadCount = conversation.unreadCount ?? 0;
              const own = preview?.senderId === user?.id;
              const senderName = preview?.sender?.displayName ?? conversation.members.find((member) => member.userId === preview?.senderId)?.user.displayName ?? "";
              const prefix = preview ? own ? "You: " : conversation.kind === "GROUP" && senderName ? `${senderName.split(" ")[0]}: ` : "" : "";
              const previewText = preview ? `${prefix}${preview.body ?? "Shared a message"}` : "Start a conversation";
              const time = preview?.createdAt ?? conversation.updatedAt ?? conversation.createdAt;
              const avatarUrl = other?.user.avatarUrl ?? null;
              const incomingRequest = isIncomingRequest(conversation, user?.id);
              const sentRequest = conversation.requestState === "PENDING" && !incomingRequest;
              return (
                <Pressable
                  key={conversation.id}
                  onPress={() => incomingRequest ? onNotice("Accept or block this message request first.") : openConversation(conversation)}
                  style={({ pressed }) => [styles.conversationRow, activeConversationId === conversation.id && styles.conversationRowActive, pressed && styles.conversationRowPressed]}
                >
                  <View>
                    <SourceAvatar title={title} source={source} size={50} avatarUrl={avatarUrl} />
                    <View style={[styles.sourceBadge, { backgroundColor: theme.color }]}>
                      <Ionicons name={theme.icon} size={9} color="#FFFFFF" />
                    </View>
                  </View>
                  <View style={styles.conversationCopy}>
                    <View style={styles.conversationTitleRow}>
                      <View style={styles.conversationNameWrap}>
                        <Text numberOfLines={1} style={styles.conversationName}>{title}</Text>
                        <View style={[styles.sourceTag, { backgroundColor: `${theme.color}22` }]}>
                          <Ionicons name={theme.icon} size={9} color={theme.color} />
                          <Text style={[styles.sourceTagText, { color: theme.color }]}>{theme.label}</Text>
                        </View>
                        {incomingRequest ? (
                          <View style={styles.requestTag}><Text style={styles.requestTagText}>Request</Text></View>
                        ) : null}
                        {sentRequest ? (
                          <View style={styles.requestTag}><Text style={styles.requestTagText}>Awaiting accept</Text></View>
                        ) : null}
                        {conversation.vanishMode ? <Ionicons name="timer-outline" size={12} color={colors.violetLight} /> : null}
                      </View>
                      <Text style={styles.conversationTime}>{time ? formatRelativeTime(time) : ""}</Text>
                    </View>
                    <View style={styles.conversationPreviewRow}>
                      <Text numberOfLines={1} style={[styles.conversationMessage, unreadCount > 0 && styles.conversationUnread]}>{previewText}</Text>
                      {unreadCount > 0 ? (
                        <View style={styles.unreadBadge}><Text style={styles.unreadBadgeText}>{unreadCount > 99 ? "99+" : unreadCount}</Text></View>
                      ) : null}
                    </View>
                    {incomingRequest ? (
                      <View style={styles.requestActions}>
                        <Pressable
                          onPress={() => void respondToRequest(conversation, "accept")}
                          disabled={requestActionBusy === conversation.id}
                          style={[styles.requestAccept, requestActionBusy === conversation.id && { opacity: 0.6 }]}
                          accessibilityLabel={`Accept message request from ${title}`}
                        >
                          <Ionicons name="checkmark" size={13} color="#FFFFFF" />
                          <Text style={styles.requestAcceptText}>Accept</Text>
                        </Pressable>
                        <Pressable
                          onPress={() => void respondToRequest(conversation, "block")}
                          disabled={requestActionBusy === conversation.id}
                          style={[styles.requestBlock, requestActionBusy === conversation.id && { opacity: 0.6 }]}
                          accessibilityLabel={`Block message request from ${title}`}
                        >
                          <Ionicons name="ban-outline" size={13} color={colors.rose} />
                          <Text style={styles.requestBlockText}>Block</Text>
                        </Pressable>
                      </View>
                    ) : null}
                  </View>
                </Pressable>
              );
            }) : (
              <View style={styles.emptyInbox}>
                <Ionicons name={sourceFilter === "requests" ? "shield-checkmark-outline" : inboxQuery || sourceFilter !== "all" ? "search-outline" : "chatbubbles-outline"} size={27} color={colors.violetLight} />
                <Text style={styles.emptyTitle}>
                  {inboxQuery
                    ? "No matching chats"
                    : sourceFilter === "requests"
                      ? "No message requests"
                      : sourceFilter !== "all" && sourceFilter !== "unread"
                        ? `No ${sourceTheme[sourceFilter].label} chats yet`
                        : sourceFilter === "unread" ? "You're all caught up" : "Room for a hello"}
                </Text>
                <Text style={styles.emptyCopy}>
                  {inboxQuery
                    ? "Try another name, source or message."
                    : sourceFilter === "requests"
                      ? "Messages from people you don't follow land here instead of your inbox. Accept to start chatting, or block to keep things calm."
                      : sourceFilter !== "all" && sourceFilter !== "unread"
                        ? `Connect ${sourceTheme[sourceFilter].label} in the API .env, restart, and sync — new threads land here.`
                        : sourceFilter === "unread"
                          ? "No unread conversations across your connected inboxes."
                          : "Start a new chat or connect Rocket.Chat and Signal to bring everything into one place."}
                </Text>
              </View>
            )}
          </GlassSurface>
        )}

        {!authenticated ? (
          <View style={styles.signInNudge}>
            <Text style={styles.nudgeTitle}>Your people are one hello away</Text>
            <Text style={styles.nudgeText}>Sign in to see real messages from Vyzu, Rocket.Chat, and Signal — share notes and start conversations.</Text>
            <AppButton title="Sign in to your inbox" onPress={onSignIn} style={{ marginTop: 13 }} />
          </View>
        ) : null}
        <View style={{ height: 26 }} />
      </ScrollView>
      </View>

      {isSplit ? (
        <View style={styles.splitThread}>
          {renderThread() ?? (
            <View style={styles.splitEmpty}>
              <View style={styles.splitEmptyIcon}><Ionicons name="chatbubbles-outline" size={27} color={colors.violetLight} /></View>
              <Text style={styles.emptyTitle}>Pick a conversation</Text>
              <Text style={styles.emptyCopy}>Choose a chat on the left to read and reply without leaving your inbox.{`\n`}Encrypted 1:1 Vyzu chats decrypt right here in your browser.</Text>
            </View>
          )}
        </View>
      ) : null}

      <IntegrationSetupSheet
        visible={setupOpen}
        integrations={integrations}
        syncing={syncing}
        onClose={() => setSetupOpen(false)}
        onSync={() => void syncNow()}
        tokenName={tokenName}
        onTokenName={setTokenName}
        twoFactorCode={twoFactorCode}
        onTwoFactorCode={setTwoFactorCode}
        tokenBusy={tokenBusy}
        generatedToken={generatedToken}
        onCreateToken={() => void createToken()}
        verifying={verifying}
        verification={verification}
        onVerify={() => void verifyConnections()}
        manualToken={manualToken}
        onManualToken={setManualToken}
        manualUserId={manualUserId}
        onManualUserId={setManualUserId}
        applyingToken={applyingToken}
        onApplyToken={() => void activateManualToken()}
      />

      <Modal visible={newChatOpen} transparent animationType="slide" onRequestClose={() => setNewChatOpen(false)} statusBarTranslucent>
        <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={styles.newChatOverlay}>
          <Pressable onPress={() => setNewChatOpen(false)} style={StyleSheet.absoluteFill} accessibilityLabel="Close new chat" />
          <View style={styles.newChatSheet}>
            <View style={styles.newChatHeader}>
              <View>
                <Text style={styles.overline}>YOUR PEOPLE</Text>
                <Text style={styles.newChatTitle}>Start a chat</Text>
              </View>
              <Pressable onPress={() => setNewChatOpen(false)} style={styles.backButton}><Ionicons name="close" size={18} color={colors.text} /></Pressable>
            </View>
            <View style={styles.inboxSearch}>
              <Ionicons name="search-outline" size={16} color={colors.textQuiet} />
              <TextInput autoFocus value={newChatQuery} onChangeText={setNewChatQuery} placeholder="Find people by name or username" placeholderTextColor={colors.textQuiet} style={styles.inboxSearchInput} />
            </View>
            {selectedUsers.length ? (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.selectedUsers}>
                {selectedUsers.map((candidate) => (
                  <Pressable key={candidate.id} onPress={() => setSelectedUsers((items) => items.filter((item) => item.id !== candidate.id))} style={styles.selectedUser}>
                    <Text style={styles.selectedUserText}>{candidate.displayName} ×</Text>
                  </Pressable>
                ))}
              </ScrollView>
            ) : null}
            {selectedUsers.length > 1 ? (
              <TextInput value={groupTitle} onChangeText={setGroupTitle} placeholder="Group name (optional)" placeholderTextColor={colors.textQuiet} style={styles.groupTitleInput} maxLength={120} />
            ) : null}
            <Pressable onPress={() => setVanishMode((value) => !value)} style={styles.vanishOption}>
              <Ionicons name={vanishMode ? "timer" : "timer-outline"} size={18} color={vanishMode ? colors.violetLight : colors.textMuted} />
              <Text style={styles.vanishText}>Disappearing messages · 24 hours</Text>
              <View style={[styles.toggle, vanishMode && styles.toggleOn]}>{vanishMode ? <View style={styles.toggleKnobOn} /> : <View style={styles.toggleKnob} />}</View>
            </Pressable>
            <ScrollView style={[styles.peopleResults, webVerticalScrollStyle]} keyboardShouldPersistTaps="handled">
              {searchingUsers ? (
                <Text style={styles.loadingText}>Searching people…</Text>
              ) : newChatQuery.trim().length < 2 ? (
                <Text style={styles.emptyCopy}>Type at least two characters to find people.</Text>
              ) : searchResults.length ? searchResults.map((candidate) => {
                const selected = selectedUsers.some((item) => item.id === candidate.id);
                return (
                  <Pressable
                    key={candidate.id}
                    onPress={() => setSelectedUsers((items) => selected ? items.filter((item) => item.id !== candidate.id) : [...items, candidate])}
                    style={styles.personResult}
                  >
                    <Avatar initials={candidate.displayName.slice(0, 1)} colors={["#7C3AED", "#06B6D4"]} size={40} />
                    <View style={styles.personCopy}>
                      <Text style={styles.personName}>{candidate.displayName}{candidate.isVerified ? "  ✓" : ""}</Text>
                      <Text style={styles.personHandle}>@{candidate.username}</Text>
                    </View>
                    <Ionicons name={selected ? "checkmark-circle" : "add-circle-outline"} size={22} color={selected ? colors.cyan : colors.textMuted} />
                  </Pressable>
                );
              }) : <Text style={styles.emptyCopy}>No people found. Try another name.</Text>}
            </ScrollView>
            <Pressable
              onPress={() => void startNewChat()}
              disabled={!selectedUsers.length || creatingChat}
              style={[styles.createChatButton, (!selectedUsers.length || creatingChat) && styles.sendDisabled]}
            >
              <Text style={styles.createChatText}>{creatingChat ? "Starting…" : selectedUsers.length > 1 ? `Create group · ${selectedUsers.length} people` : "Start conversation"}</Text>
              <Ionicons name="arrow-forward" size={17} color="#FFFFFF" />
            </Pressable>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      <Modal visible={aiOpen} transparent animationType="slide" onRequestClose={() => setAiOpen(false)} statusBarTranslucent>
        <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={styles.newChatOverlay}>
          <Pressable onPress={() => setAiOpen(false)} style={StyleSheet.absoluteFill} accessibilityLabel="Close AI Helper" />
          <View style={styles.aiSheet}>
            <View style={styles.newChatHeader}>
              <View style={{ flex: 1 }}>
                <Text style={styles.overline}>AI HELPER · OPT-IN & LOCAL</Text>
                <Text style={styles.newChatTitle}>Summarize unread</Text>
                <Text style={styles.aiSub}>Runs on-device in your browser. Optional local-model hook from Settings is tried first; nothing is sent to paid APIs.</Text>
              </View>
              <Pressable onPress={() => setAiOpen(false)} style={styles.backButton}><Ionicons name="close" size={18} color={colors.text} /></Pressable>
            </View>
            <View style={styles.aiSummaryBox}>
              {summarizing ? (
                <View style={styles.aiLoadingRow}>
                  <Ionicons name="sparkles" size={15} color={colors.cyan} />
                  <Text style={styles.aiEmpty}>Reading your unread messages on this device…</Text>
                </View>
              ) : summaryLines.length ? summaryLines.map((line, index) => (
                <View key={`${index}-${line.slice(0, 12)}`} style={styles.aiBulletRow}>
                  <Text style={styles.aiBullet}>✦</Text>
                  <Text style={styles.aiBulletText}>{line}</Text>
                </View>
              )) : (
                <Text style={styles.aiEmpty}>Tap “Summarize unread” to catch up on unread conversations without leaving this device.</Text>
              )}
            </View>
            {summaryLines.length && !summarizing ? (
              <Text style={styles.aiEngine}>Engine: {summaryEngine === "local-model" ? "your local model hook" : "on-device extractive summarizer"} · {summaryLines.length} highlights · {prefs.localModelUrl ? "local endpoint configured" : "no network"}</Text>
            ) : null}
            <AppButton title={summarizing ? "Summarizing…" : "Summarize unread"} onPress={() => void summarizeUnread()} loading={summarizing} disabled={summarizing} icon={<Ionicons name="sparkles" size={15} color="#FFFFFF" />} style={{ marginTop: 12 }} />
            <Text style={styles.aiFootnote}>AI Helper is a Comfort & Privacy Lab opt-in. Turn it off any time in Settings.</Text>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

function SourceAvatar({ title, source, size, avatarUrl }: { title: string; source: InboxSource; size: number; avatarUrl?: string | null }) {
  const theme = sourceTheme[source];
  const initials = title.split(/\s+/).filter(Boolean).map((word) => word[0]).join("").slice(0, 2).toUpperCase() || "V";
  return <Avatar initials={initials} colors={theme.gradient} size={size} {...(avatarUrl ? { image: { uri: avatarUrl } } : {})} />;
}

function IntegrationSetupSheet({
  visible,
  integrations,
  syncing,
  onClose,
  onSync,
  tokenName,
  onTokenName,
  twoFactorCode,
  onTwoFactorCode,
  tokenBusy,
  generatedToken,
  onCreateToken,
  verifying,
  verification,
  onVerify,
  manualToken,
  onManualToken,
  manualUserId,
  onManualUserId,
  applyingToken,
  onApplyToken
}: {
  visible: boolean;
  integrations: InboxIntegrationOverview | null;
  syncing: boolean;
  onClose: () => void;
  onSync: () => void;
  tokenName: string;
  onTokenName: (value: string) => void;
  twoFactorCode: string;
  onTwoFactorCode: (value: string) => void;
  tokenBusy: boolean;
  generatedToken: RocketChatPersonalToken | null;
  onCreateToken: () => void;
  verifying: boolean;
  verification: InboxIntegrationVerification | null;
  onVerify: () => void;
  manualToken: string;
  onManualToken: (value: string) => void;
  manualUserId: string;
  onManualUserId: (value: string) => void;
  applyingToken: boolean;
  onApplyToken: () => void;
}) {
  const statuses: InboxIntegrationStatus[] = integrations ? [integrations.rocketchat, integrations.signal] : [];
  const connectedCount = statuses.filter((status) => status.configured).length;
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={styles.newChatOverlay}>
        <Pressable onPress={onClose} style={StyleSheet.absoluteFill} accessibilityLabel="Close connected inbox settings" />
        <View style={styles.setupSheet}>
          <View style={styles.newChatHeader}>
            <View>
              <Text style={styles.overline}>UNIFIED INBOX</Text>
              <Text style={styles.newChatTitle}>Connected accounts</Text>
              <Text style={styles.setupSubtitle}>{connectedCount} of 2 bridges live{integrations?.owner ? ` · owner @${integrations.owner.username}` : ""}</Text>
            </View>
            <Pressable onPress={onClose} style={styles.backButton}><Ionicons name="close" size={18} color={colors.text} /></Pressable>
          </View>
          <ScrollView style={[styles.setupScroll, webVerticalScrollStyle]} showsVerticalScrollIndicator keyboardShouldPersistTaps="handled">
            {statuses.map((status) => {
              const theme = sourceTheme[status.id];
              const tone = integrationTone(status);
              const detail = status.id === "signal"
                ? status.url
                  ? `${status.url}${status.number ? ` · ${status.number}` : ""}${status.mode ? ` · ${status.mode}` : ""}`
                  : "Set SIGNAL_API_URL and SIGNAL_NUMBER in the API .env, then restart the API."
                : status.url
                  ? `${status.url}${status.authMethod ? ` · ${status.authMethod === "password" ? "password login" : "personal access token"}` : ""}`
                  : "Set ROCKETCHAT_URL plus credentials (or a generated token) in the API .env, then restart the API.";
              return (
                <View key={status.id} style={styles.setupCard}>
                  <View style={styles.setupCardHead}>
                    <View style={[styles.setupIcon, { backgroundColor: `${theme.color}22` }]}>
                      <Ionicons name={theme.icon} size={16} color={theme.color} />
                    </View>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={styles.setupTitle}>{status.label}</Text>
                      <View style={styles.setupStateRow}>
                        <View style={[styles.statusDot, { backgroundColor: tone }]} />
                        <Text style={[styles.setupState, { color: tone }]}>{integrationStateLabel(status)}</Text>
                      </View>
                    </View>
                    <Text style={styles.setupMeta}>{status.messages} msgs</Text>
                  </View>
                  <Text style={styles.setupDetail}>{detail}</Text>
                  {status.lastSyncAt || status.lastError ? (
                    <Text style={styles.setupDetail}>
                      {status.lastSyncAt ? `Last sync ${formatRelativeTime(status.lastSyncAt)} · polls every ${Math.round(status.syncIntervalMs / 1000)}s` : ""}
                    </Text>
                  ) : null}
                  {status.lastError ? <Text style={styles.setupError}>{status.lastError}</Text> : null}
                </View>
              );
            })}

            {integrations?.viewerIsOwner ? (
              <>
                <AppButton title={verifying ? "Testing connections…" : "Test connections"} variant="secondary" onPress={onVerify} disabled={verifying} loading={verifying} style={{ marginTop: 4 }} />
                <AppButton title={syncing ? "Syncing…" : "Sync now"} variant="outline" onPress={onSync} disabled={syncing} loading={syncing} style={{ marginTop: 8 }} />
              </>
            ) : (
              <Text style={styles.setupHint}>
                {integrations?.owner ? `Only @${integrations.owner.username} can sync or configure connected accounts.` : "Sign in as the inbox owner to sync connected accounts."}
              </Text>
            )}

            {verification ? (
              <View style={styles.verifyCard}>
                <View style={styles.tokenHead}>
                  <Ionicons name="shield-checkmark-outline" size={15} color={colors.violetLight} />
                  <Text style={styles.setupTitle}>Connection test</Text>
                </View>
                <Text style={[styles.verifyLine, { color: verification.rocketchat.ok ? colors.green : colors.rose }]}>
                  {verification.rocketchat.ok
                    ? `Rocket.Chat: signed in${verification.rocketchat.username ? ` as @${verification.rocketchat.username}` : ""} via ${verification.rocketchat.authMethod === "token" ? "personal access token" : "password"} · ${verification.rocketchat.rooms ?? 0} rooms visible`
                    : `Rocket.Chat: ${verification.rocketchat.error ?? "verification failed"}`}
                </Text>
                <Text style={[styles.verifyLine, { color: verification.signal.ok ? colors.green : colors.rose }]}>
                  {verification.signal.ok
                    ? `Signal: ${verification.signal.mode ? `${verification.signal.mode} mode · ` : ""}${verification.signal.number ?? "number"} registered${typeof verification.signal.groups === "number" ? ` · ${verification.signal.groups} groups` : ""}${verification.signal.listening ? " · listening live" : ""}`
                    : `Signal: ${verification.signal.error ?? "verification failed"}`}
                </Text>
              </View>
            ) : null}

            {integrations?.viewerIsOwner ? (
              <View style={styles.tokenCard}>
                <View style={styles.tokenHead}>
                  <Ionicons name="key-outline" size={15} color={colors.violetLight} />
                  <Text style={styles.setupTitle}>Rocket.Chat personal access token</Text>
                </View>
                <Text style={styles.setupHint}>
                  Uses ROCKETCHAT_USER + ROCKETCHAT_PASSWORD once to mint a personal access token. Vyzu verifies it, saves ROCKETCHAT_AUTH_TOKEN + ROCKETCHAT_USER_ID to the API .env, and switches to token auth immediately.
                </Text>
                <TextInput
                  value={tokenName}
                  onChangeText={onTokenName}
                  placeholder="Token name (e.g. Vyzu Inbox)"
                  placeholderTextColor={colors.textQuiet}
                  style={styles.setupInput}
                  maxLength={120}
                />
                <TextInput
                  value={twoFactorCode}
                  onChangeText={onTwoFactorCode}
                  placeholder="Two-factor code (only if 2FA is enabled)"
                  placeholderTextColor={colors.textQuiet}
                  style={styles.setupInput}
                  maxLength={16}
                  keyboardType="number-pad"
                />
                <AppButton title={tokenBusy ? "Generating…" : "Generate token"} variant="outline" onPress={onCreateToken} disabled={!tokenName.trim() || tokenBusy} loading={tokenBusy} />
                {generatedToken ? (
                  <View style={styles.tokenResult}>
                    <Text style={styles.tokenResultLabel}>
                      {generatedToken.persisted
                        ? `Verified and saved to .env${generatedToken.envPath ? ` (${generatedToken.envPath})` : ""} — active now, no restart needed.`
                        : "Add these to the API .env and restart the API:"}
                    </Text>
                    <Text selectable style={styles.tokenValue}>ROCKETCHAT_AUTH_TOKEN={generatedToken.token}</Text>
                    <Text selectable style={styles.tokenValue}>ROCKETCHAT_USER_ID={generatedToken.userId}</Text>
                  </View>
                ) : null}
              </View>
            ) : null}

            {integrations?.viewerIsOwner ? (
              <View style={styles.tokenCard}>
                <View style={styles.tokenHead}>
                  <Ionicons name="key-outline" size={15} color={colors.violetLight} />
                  <Text style={styles.setupTitle}>Activate an existing Rocket.Chat token</Text>
                </View>
                <Text style={styles.setupHint}>
                  Paste a personal access token and its user ID from Rocket.Chat (Profile → Personal Access Tokens). Vyzu verifies them, saves them to the API .env, and switches to token auth without a restart.
                </Text>
                <TextInput
                  value={manualToken}
                  onChangeText={onManualToken}
                  placeholder="ROCKETCHAT_AUTH_TOKEN"
                  placeholderTextColor={colors.textQuiet}
                  style={styles.setupInput}
                  autoCapitalize="none"
                  autoCorrect={false}
                  secureTextEntry
                />
                <TextInput
                  value={manualUserId}
                  onChangeText={onManualUserId}
                  placeholder="ROCKETCHAT_USER_ID"
                  placeholderTextColor={colors.textQuiet}
                  style={styles.setupInput}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                <AppButton title={applyingToken ? "Verifying…" : "Verify & activate token"} variant="outline" onPress={onApplyToken} disabled={!manualToken.trim() || !manualUserId.trim() || applyingToken} loading={applyingToken} />
              </View>
            ) : null}

            <Text style={styles.setupHint}>
              Connected accounts are shared across this Vyzu instance and shown only to their owner. Incoming Rocket.Chat and Signal messages keep syncing in the background.
            </Text>
            <AppButton title="Done" onPress={onClose} style={{ marginTop: 14 }} />
            <View style={{ height: 12 }} />
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, minHeight: 0, backgroundColor: "transparent" },
  threadScroll: { flex: 1, minHeight: 0 },
  content: { alignSelf: "center", width: "100%", padding: spacing.md, paddingTop: 16 },
  inboxHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 15 },
  headerActions: { flexDirection: "row", alignItems: "center", gap: 10 },
  aiPill: { flexDirection: "row", alignItems: "center", gap: 5, height: 32, paddingHorizontal: 10, borderRadius: 99, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  aiPillOn: { backgroundColor: "rgba(6,182,212,0.10)", borderColor: "rgba(6,182,212,0.28)" },
  aiPillText: { color: colors.textMuted, fontSize: 9, fontWeight: "700" },
  splitRoot: { flexDirection: "row", width: "100%", maxWidth: 1180, alignSelf: "center" },
  splitList: { width: 392, minHeight: 0, borderRightWidth: 1, borderRightColor: colors.border },
  splitListFull: { flex: 1, minHeight: 0 },
  splitThread: { flex: 1, minHeight: 0, minWidth: 0 },
  splitEmpty: { flex: 1, alignItems: "center", justifyContent: "center", padding: 30, gap: 8 },
  splitEmptyIcon: { width: 54, height: 54, borderRadius: 19, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(124,58,237,0.12)", borderWidth: 1, borderColor: "rgba(167,139,250,0.22)", marginBottom: 3 },
  topicBar: { paddingHorizontal: 12, paddingTop: 9, paddingBottom: 7, borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: "rgba(9,9,11,0.35)" },
  topicRail: { flexDirection: "row", gap: 6, paddingRight: 6 },
  topicChip: { height: 28, paddingHorizontal: 11, borderRadius: 99, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  topicChipActive: { backgroundColor: "rgba(124,58,237,0.18)", borderColor: "rgba(167,139,250,0.45)" },
  topicChipText: { color: colors.textMuted, fontSize: 9.5, fontWeight: "700" },
  topicChipTextActive: { color: colors.violetLight },
  topicHint: { color: colors.textQuiet, fontSize: 8.5, marginTop: 5 },
  messageTopicTag: { alignSelf: "flex-start", paddingHorizontal: 7, paddingVertical: 2, borderRadius: 99, marginBottom: 5, backgroundColor: "rgba(167,139,250,0.18)" },
  messageTopicText: { color: colors.violetLight, fontSize: 8.5, fontWeight: "800" },
  composerMeta: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, paddingHorizontal: 12, paddingTop: 8, paddingBottom: 2, borderTopWidth: 1, borderTopColor: colors.border },
  metaChip: { flexDirection: "row", alignItems: "center", gap: 5, height: 27, paddingHorizontal: 9, borderRadius: 99, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  metaChipActive: { backgroundColor: "rgba(251,113,133,0.12)", borderColor: "rgba(251,113,133,0.35)" },
  metaChipText: { color: colors.textMuted, fontSize: 8.5, fontWeight: "700" },
  composerPrivacy: { color: colors.textQuiet, fontSize: 8, flexShrink: 1, marginLeft: "auto" },
  aiSheet: { width: "100%", maxWidth: 560, alignSelf: "center", padding: 18, paddingBottom: 24, borderTopLeftRadius: 25, borderTopRightRadius: 25, backgroundColor: colors.background, borderWidth: 1, borderColor: colors.border },
  aiSub: { color: colors.textMuted, fontSize: 9.5, lineHeight: 14, marginTop: 5 },
  aiSummaryBox: { marginTop: 13, padding: 13, borderRadius: 16, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, gap: 8, minHeight: 92 },
  aiLoadingRow: { flexDirection: "row", alignItems: "center", gap: 7 },
  aiEmpty: { color: colors.textMuted, fontSize: 10, lineHeight: 15, flex: 1 },
  aiBulletRow: { flexDirection: "row", alignItems: "flex-start", gap: 7 },
  aiBullet: { color: colors.cyan, fontSize: 10, marginTop: 1 },
  aiBulletText: { flex: 1, color: colors.text, fontSize: 10.5, lineHeight: 16 },
  aiEngine: { color: colors.textQuiet, fontSize: 8.5, marginTop: 8 },
  aiFootnote: { color: colors.textQuiet, fontSize: 8.5, lineHeight: 13, marginTop: 9, textAlign: "center" },
  headerIconButton: { width: 38, height: 38, borderRadius: 14, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  overline: { color: colors.textQuiet, fontSize: 8, letterSpacing: 1.5, fontWeight: "700", marginBottom: 4 },
  pageTitle: { color: colors.text, fontSize: 30, letterSpacing: -1.2, fontWeight: "800" },
  profileShortcut: { padding: 3, borderRadius: 99, borderWidth: 1, borderColor: "rgba(167,139,250,0.45)" },
  modeRail: { flexDirection: "row", backgroundColor: colors.surface, borderRadius: 14, padding: 4, borderWidth: 1, borderColor: colors.border, marginBottom: 12 },
  modeTab: { flex: 1, height: 37, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 7, borderRadius: 10 },
  modeTabActive: { backgroundColor: "#25212F", borderWidth: 1, borderColor: "rgba(167,139,250,0.17)" },
  modeTabActiveText: { color: colors.text, fontSize: 10, fontWeight: "700" },
  modeTabText: { color: colors.textMuted, fontSize: 10, fontWeight: "600" },
  integrationStrip: { flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 14 },
  integrationChip: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6, height: 36, paddingHorizontal: 10, borderRadius: 12, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  integrationLabel: { color: colors.text, fontSize: 9.5, fontWeight: "700" },
  integrationState: { flexShrink: 1, color: colors.textMuted, fontSize: 8.5 },
  integrationManage: { width: 36, height: 36, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  statusDot: { width: 6, height: 6, borderRadius: 3 },
  noteSection: { padding: 15, borderRadius: 19, marginBottom: 17 },
  noteHeading: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  noteExpires: { color: colors.textQuiet, fontSize: 8, fontWeight: "700", letterSpacing: 1, marginBottom: 15 },
  notesRail: { gap: 15, paddingBottom: 2 },
  noteItem: { width: 58, alignItems: "center", gap: 6 },
  noteBubble: { width: 54, height: 54, borderRadius: 20, alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: colors.borderStrong, paddingHorizontal: 5 },
  noteBubbleOwn: { backgroundColor: "#1D1830", borderStyle: "dashed", borderColor: "rgba(167,139,250,0.45)" },
  noteBubbleReal: { backgroundColor: "#1B2436", borderColor: "rgba(103,232,249,0.28)" },
  noteAdd: { color: colors.violetLight, fontSize: 26, fontWeight: "300" },
  noteEmoji: { fontSize: 21 },
  noteBodySmall: { color: colors.text, fontSize: 8, lineHeight: 11, textAlign: "center", fontWeight: "600" },
  noteName: { color: colors.textMuted, fontSize: 8, width: 64, textAlign: "center" },
  noteComposer: { height: 40, flexDirection: "row", alignItems: "center", gap: 8, marginTop: 12, borderRadius: 13, backgroundColor: "rgba(9,9,11,0.45)", borderWidth: 1, borderColor: colors.border, paddingHorizontal: 10 },
  noteInput: { flex: 1, color: colors.text, fontSize: 10, paddingVertical: 0 },
  noteCounter: { color: colors.textQuiet, fontSize: 8 },
  noteSend: { width: 25, height: 25, borderRadius: 9, backgroundColor: colors.violet, alignItems: "center", justifyContent: "center" },
  messageHeading: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  searchToggle: { padding: 5, marginBottom: 4 },
  filterRail: { gap: 7, paddingBottom: 11 },
  filterChip: { flexDirection: "row", alignItems: "center", gap: 6, height: 32, paddingHorizontal: 11, borderRadius: 99, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  filterChipText: { color: colors.textMuted, fontSize: 9.5, fontWeight: "700" },
  filterCount: { minWidth: 17, height: 17, paddingHorizontal: 4, borderRadius: 9, alignItems: "center", justifyContent: "center", backgroundColor: colors.surfaceElevated },
  filterCountText: { color: colors.textMuted, fontSize: 8, fontWeight: "800" },
  inboxSearch: { flexDirection: "row", alignItems: "center", gap: 9, height: 42, borderRadius: 13, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, paddingHorizontal: 12, marginBottom: 10 },
  inboxSearchInput: { flex: 1, color: colors.text, fontSize: 11, paddingVertical: 0 },
  demoChats: { borderRadius: 19, overflow: "hidden" },
  conversationRow: { flexDirection: "row", alignItems: "center", paddingHorizontal: 13, paddingVertical: 11, gap: 12, borderBottomWidth: 1, borderColor: colors.border },
  conversationRowPressed: { backgroundColor: "rgba(124,58,237,0.10)" },
  conversationRowActive: { backgroundColor: "rgba(124,58,237,0.12)" },
  requestTag: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 99, backgroundColor: "rgba(251,191,36,0.14)", borderWidth: 1, borderColor: "rgba(251,191,36,0.3)" },
  requestTagText: { color: colors.amber, fontSize: 7.5, fontWeight: "800", letterSpacing: 0.2 },
  requestActions: { flexDirection: "row", gap: 7, marginTop: 8 },
  requestAccept: { flexDirection: "row", alignItems: "center", gap: 4, height: 28, paddingHorizontal: 11, borderRadius: 99, backgroundColor: colors.violet },
  requestAcceptText: { color: "#FFFFFF", fontSize: 9, fontWeight: "800" },
  requestBlock: { flexDirection: "row", alignItems: "center", gap: 4, height: 28, paddingHorizontal: 11, borderRadius: 99, backgroundColor: "rgba(251,113,133,0.10)", borderWidth: 1, borderColor: "rgba(251,113,133,0.28)" },
  requestBlockText: { color: colors.rose, fontSize: 9, fontWeight: "800" },
  conversationCopy: { flex: 1, minWidth: 0 },
  conversationTitleRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  conversationNameWrap: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 },
  conversationName: { flexShrink: 1, color: colors.text, fontSize: 12, fontWeight: "700" },
  conversationTime: { color: colors.textQuiet, fontSize: 8.5 },
  conversationPreviewRow: { flexDirection: "row", alignItems: "center", gap: 7, marginTop: 5 },
  conversationMessage: { flex: 1, color: colors.textMuted, fontSize: 9.5 },
  conversationUnread: { color: colors.text, fontWeight: "700" },
  unreadBadge: { minWidth: 19, height: 19, paddingHorizontal: 5, borderRadius: 10, alignItems: "center", justifyContent: "center", backgroundColor: colors.cyan },
  unreadBadgeText: { color: "#04141A", fontSize: 8.5, fontWeight: "800" },
  sourceBadge: { position: "absolute", right: -1, bottom: -1, width: 18, height: 18, borderRadius: 9, alignItems: "center", justifyContent: "center", borderWidth: 2, borderColor: colors.background },
  sourceTag: { paddingHorizontal: 5, paddingVertical: 2, borderRadius: 6 },
  sourceTagText: { fontSize: 7, fontWeight: "800", letterSpacing: 0.2 },
  loadingText: { color: colors.textMuted, fontSize: 11, textAlign: "center", padding: 25 },
  emptyInbox: { minHeight: 170, alignItems: "center", justifyContent: "center", gap: 8, paddingHorizontal: 26 },
  emptyTitle: { color: colors.text, fontSize: 13, fontWeight: "700", textAlign: "center" },
  emptyCopy: { color: colors.textMuted, fontSize: 10, lineHeight: 15, textAlign: "center" },
  signInNudge: { marginTop: 17, padding: 16, borderRadius: 18, backgroundColor: "rgba(124,58,237,0.09)", borderWidth: 1, borderColor: "rgba(167,139,250,0.14)" },
  nudgeTitle: { color: colors.text, fontSize: 12, fontWeight: "700" },
  nudgeText: { color: colors.textMuted, fontSize: 10, lineHeight: 15, marginTop: 5 },
  threadHeader: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 13, paddingVertical: 11, borderBottomWidth: 1, borderColor: colors.border, backgroundColor: "rgba(9,9,11,0.55)" },
  backButton: { width: 34, height: 34, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: colors.surfaceElevated },
  threadTitleRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  threadName: { flexShrink: 1, color: colors.text, fontSize: 12.5, fontWeight: "700" },
  threadSourceTag: { flexDirection: "row", alignItems: "center", gap: 3, paddingHorizontal: 5, paddingVertical: 2, borderRadius: 6 },
  threadSourceText: { fontSize: 7, fontWeight: "800", letterSpacing: 0.2 },
  threadPresence: { color: colors.textQuiet, fontSize: 8.5, marginTop: 3 },
  threadTyping: { color: colors.green, fontWeight: "700" },
  messageList: { flexGrow: 1, paddingHorizontal: 14, paddingVertical: 12, gap: 8, justifyContent: "flex-end" },
  threadEmpty: { flex: 1, minHeight: 340, alignItems: "center", justifyContent: "center", gap: 8, paddingHorizontal: 30 },
  threadEmptyIcon: { width: 46, height: 46, borderRadius: 16, alignItems: "center", justifyContent: "center", marginBottom: 4 },
  chatDay: { alignSelf: "center", paddingVertical: 8 },
  chatDayText: { color: colors.textQuiet, fontSize: 8, fontWeight: "700", letterSpacing: 1 },
  messageBubble: { maxWidth: "84%", paddingHorizontal: 12, paddingVertical: 9, borderRadius: 18 },
  messageOwn: { backgroundColor: colors.violet, alignSelf: "flex-end", borderBottomRightRadius: 6 },
  messageOther: { backgroundColor: colors.surfaceElevated, alignSelf: "flex-start", borderBottomLeftRadius: 6, borderWidth: 1, borderColor: colors.border },
  messageSender: { fontSize: 8.5, fontWeight: "800", marginBottom: 4 },
  messageText: { color: colors.text, fontSize: 11.5, lineHeight: 17 },
  messageMetaRow: { flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 6, marginTop: 4 },
  messageTime: { color: colors.textQuiet, fontSize: 7.5 },
  reactionRow: { flexDirection: "row", flexWrap: "wrap", gap: 4, marginTop: 5 },
  reactionChip: { overflow: "hidden", borderRadius: 9, backgroundColor: "rgba(9,9,11,0.24)", paddingHorizontal: 6, paddingVertical: 2 },
  reactionChipMine: { backgroundColor: "rgba(9,9,11,0.42)", borderWidth: 1, borderColor: "rgba(255,255,255,0.28)" },
  reactionChipText: { color: colors.text, fontSize: 10 },
  reactionPicker: { flexDirection: "row", justifyContent: "space-around", paddingVertical: 8, paddingHorizontal: 10, borderTopWidth: 1, borderColor: colors.border, backgroundColor: "rgba(9,9,11,0.7)" },
  reactionOption: { width: 39, height: 36, alignItems: "center", justifyContent: "center", borderRadius: 12, backgroundColor: colors.surfaceElevated },
  reactionEmoji: { fontSize: 20 },
  composer: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 13, paddingVertical: 11, borderTopWidth: 1, borderColor: colors.border, backgroundColor: "rgba(9,9,11,0.65)" },
  messageInput: { flex: 1, height: 40, borderRadius: 15, backgroundColor: colors.surface, color: colors.text, paddingHorizontal: 13, fontSize: 11.5, borderWidth: 1, borderColor: colors.border },
  sendButton: { width: 36, height: 36, borderRadius: 13, alignItems: "center", justifyContent: "center" },
  sendDisabled: { opacity: 0.48 },
  newChatOverlay: { flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(0,0,0,0.58)" },
  newChatSheet: { maxHeight: "84%", minHeight: 420, padding: 18, paddingBottom: 26, borderTopLeftRadius: 25, borderTopRightRadius: 25, backgroundColor: colors.background, borderWidth: 1, borderColor: colors.border },
  newChatHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 14 },
  newChatTitle: { color: colors.text, fontSize: 22, fontWeight: "800" },
  selectedUsers: { gap: 7, paddingBottom: 9 },
  selectedUser: { paddingHorizontal: 10, paddingVertical: 7, borderRadius: 99, backgroundColor: "rgba(124,58,237,0.18)", borderWidth: 1, borderColor: "rgba(167,139,250,0.3)" },
  selectedUserText: { color: colors.violetLight, fontSize: 10, fontWeight: "600" },
  groupTitleInput: { height: 40, borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, paddingHorizontal: 11, color: colors.text, fontSize: 11, marginBottom: 8 },
  vanishOption: { flexDirection: "row", alignItems: "center", gap: 9, paddingVertical: 12, borderBottomWidth: 1, borderColor: colors.border },
  vanishText: { flex: 1, color: colors.textMuted, fontSize: 10 },
  toggle: { width: 36, height: 21, justifyContent: "center", borderRadius: 12, backgroundColor: colors.surfaceElevated, paddingHorizontal: 3 },
  toggleOn: { backgroundColor: colors.violet },
  toggleKnob: { width: 15, height: 15, borderRadius: 8, backgroundColor: colors.textQuiet },
  toggleKnobOn: { width: 15, height: 15, borderRadius: 8, backgroundColor: "#FFFFFF", alignSelf: "flex-end" },
  peopleResults: { flexGrow: 0, minHeight: 90, marginVertical: 8 },
  personResult: { flexDirection: "row", alignItems: "center", gap: 11, paddingVertical: 9, borderBottomWidth: 1, borderColor: colors.border },
  personCopy: { flex: 1 },
  personName: { color: colors.text, fontSize: 11, fontWeight: "700" },
  personHandle: { color: colors.textMuted, fontSize: 9, marginTop: 3 },
  createChatButton: { height: 45, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, borderRadius: 14, backgroundColor: colors.violet, marginTop: 5 },
  createChatText: { color: "#FFFFFF", fontSize: 11, fontWeight: "700" },
  setupSheet: { maxHeight: "90%", minHeight: 460, paddingTop: 18, paddingHorizontal: 18, borderTopLeftRadius: 25, borderTopRightRadius: 25, backgroundColor: colors.background, borderWidth: 1, borderColor: colors.border },
  setupSubtitle: { color: colors.textMuted, fontSize: 9.5, marginTop: 4 },
  setupScroll: { flexGrow: 0 },
  setupCard: { padding: 13, borderRadius: 16, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, marginBottom: 9 },
  setupCardHead: { flexDirection: "row", alignItems: "center", gap: 10 },
  setupIcon: { width: 34, height: 34, borderRadius: 11, alignItems: "center", justifyContent: "center" },
  setupTitle: { color: colors.text, fontSize: 12, fontWeight: "700" },
  setupStateRow: { flexDirection: "row", alignItems: "center", gap: 5, marginTop: 3 },
  setupState: { fontSize: 9, fontWeight: "700" },
  setupMeta: { color: colors.textQuiet, fontSize: 8.5 },
  setupDetail: { color: colors.textMuted, fontSize: 9, lineHeight: 14, marginTop: 8 },
  setupError: { color: colors.rose, fontSize: 9, lineHeight: 14, marginTop: 6 },
  setupHint: { color: colors.textQuiet, fontSize: 9, lineHeight: 14, marginTop: 8 },
  tokenCard: { padding: 13, borderRadius: 16, backgroundColor: "rgba(124,58,237,0.08)", borderWidth: 1, borderColor: "rgba(167,139,250,0.2)", marginTop: 12, gap: 8 },
  tokenHead: { flexDirection: "row", alignItems: "center", gap: 6 },
  setupInput: { height: 40, borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, paddingHorizontal: 11, color: colors.text, fontSize: 10.5 },
  tokenResult: { padding: 10, borderRadius: 12, backgroundColor: "rgba(9,9,11,0.55)", borderWidth: 1, borderColor: colors.border, gap: 5 },
  tokenResultLabel: { color: colors.textMuted, fontSize: 8.5, marginBottom: 2 },
  verifyCard: { padding: 13, borderRadius: 16, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, marginTop: 12, gap: 6 },
  verifyLine: { fontSize: 9.5, lineHeight: 14, fontWeight: "600" },
  tokenValue: { color: colors.cyan, fontSize: 9, lineHeight: 13 }
});
