import { useEffect, useState } from "react";
import {
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
  useWindowDimensions
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { AppButton, GlassSurface } from "../components/Primitives";
import { NumberBadge } from "../components/NumberBadge";
import { SPEECH_LANGS } from "../services/speech";
import { usePreferences, type Density, type HiddenTab, type SendMode } from "../services/preferences";
import {
  applyRestoredVault,
  exportVyzuBackup,
  parseVyzuBackup,
  readActiveVault,
  resetVaultTaste,
  subscribeVault,
  vyzuBackupFilename,
  VYZU_BACKUP_MIME
} from "../services/local-vault";
import { colors, radius, spacing, themeMeta } from "../theme/tokens";
import { webVerticalScrollStyle } from "../theme/web-scroll";
import type { UserProfile } from "../services/api";

const DENSITIES: Array<{ id: Density; label: string }> = [
  { id: "compact", label: "Compact" },
  { id: "cozy", label: "Cozy" },
  { id: "airy", label: "Airy" }
];

const SEND_MODES: Array<{ id: SendMode; label: string; hint: string }> = [
  { id: "send", label: "Normal Send", hint: "Sends immediately with typing + delivery cues." },
  { id: "silent", label: "Send Silently", hint: "Skips the typing indicator for a quieter hello." },
  { id: "schedule", label: "Schedule Send", hint: "Holds each message and delivers after your chosen delay." }
];

const HIDDEN_TAB_OPTIONS: Array<{ id: HiddenTab; label: string; icon: "play-circle-outline" | "reader-outline" | "compass-outline" | "sparkles-outline"; hint: string }> = [
  { id: "reels", label: "Reels", icon: "play-circle-outline", hint: "Hide the Reels tab from navigation." },
  { id: "notes", label: "Notes", icon: "reader-outline", hint: "Hide the 24-hour Notes rail in Inbox." },
  { id: "hub", label: "Hub", icon: "compass-outline", hint: "Hide Hub & Marketplace from navigation." },
  { id: "ai", label: "AI Helper", icon: "sparkles-outline", hint: "Hide AI Helper surfaces entirely." }
];

function FontSizeSlider({ value, onChange }: { value: number; onChange: (value: number) => void }) {
  const steps = [13, 14, 15, 16, 17, 18];
  return (
    <View style={styles.sliderWrap}>
      <Pressable accessibilityLabel="Smaller text" onPress={() => onChange(Math.max(13, value - 1))} style={styles.sliderStep}>
        <Text style={styles.sliderStepText}>A−</Text>
      </Pressable>
      <View style={styles.sliderTrackRow}>
        <View style={styles.sliderTrack}>
          <View style={[styles.sliderFill, { width: `${((value - 13) / 5) * 100}%` }]} />
        </View>
        <View style={styles.sliderTicks}>
          {steps.map((step) => (
            <Pressable key={step} accessibilityLabel={`Text size ${step}`} onPress={() => onChange(step)} hitSlop={6} style={styles.sliderTickHit}>
              <View style={[styles.sliderTick, value >= step && styles.sliderTickActive]} />
            </Pressable>
          ))}
        </View>
      </View>
      <Pressable accessibilityLabel="Larger text" onPress={() => onChange(Math.min(18, value + 1))} style={styles.sliderStep}>
        <Text style={styles.sliderStepText}>A+</Text>
      </Pressable>
      <Text style={styles.sliderValue}>{value}px</Text>
    </View>
  );
}

function RowSwitch({
  title,
  hint,
  value,
  onValueChange,
  icon
}: {
  title: string;
  hint: string;
  value: boolean;
  onValueChange: (value: boolean) => void;
  icon?: "shield-checkmark-outline" | "phone-portrait-outline" | "sparkles-outline" | "play-skip-forward-outline" | "play-circle-outline" | "reader-outline" | "compass-outline" | "cloud-offline-outline" | "moon-outline";
}) {
  return (
    <View style={styles.row}>
      {icon ? <Ionicons name={icon} size={17} color={colors.violetLight} style={{ marginTop: 2 }} /> : null}
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={styles.rowTitle}>{title}</Text>
        <Text style={styles.rowHint}>{hint}</Text>
      </View>
      <Switch
        value={value}
        onValueChange={onValueChange}
        trackColor={{ false: "#33333D", true: colors.violet }}
        thumbColor="#FFFFFF"
        ios_backgroundColor="#33333D"
      />
    </View>
  );
}

export function SettingsScreen({
  visible,
  onClose,
  onNotice,
  user,
  authenticated
}: {
  visible: boolean;
  onClose: () => void;
  onNotice: (message: string) => void;
  user: UserProfile | null;
  authenticated: boolean;
}) {
  const { prefs, update, toggleHiddenTab, reset } = usePreferences();
  const { height, width } = useWindowDimensions();
  const [modelDraft, setModelDraft] = useState(prefs.localModelUrl);
  const [identityNote, setIdentityNote] = useState("");
  const [vaultUpdatedAt, setVaultUpdatedAt] = useState<string | null>(null);
  const [backupPass, setBackupPass] = useState("");
  const [backupConfirm, setBackupConfirm] = useState("");
  const [restorePass, setRestorePass] = useState("");
  const [backupBusy, setBackupBusy] = useState<"export" | "restore" | null>(null);
  const [backupStatus, setBackupStatus] = useState<{ tone: "ok" | "error"; message: string } | null>(null);
  const [tasteResetting, setTasteResetting] = useState(false);

  useEffect(() => {
    if (!visible) return;
    let active = true;
    void readActiveVault()
      .then((snapshot) => {
        if (active) setVaultUpdatedAt(snapshot?.updatedAt ?? null);
      })
      .catch(() => undefined);
    const unsubscribe = subscribeVault((event) => {
      if (active) setVaultUpdatedAt(event.snapshot.updatedAt);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [visible]);

  // Never keep passphrases around after the sheet closes.
  useEffect(() => {
    if (visible) return;
    setBackupPass("");
    setBackupConfirm("");
    setRestorePass("");
    setBackupBusy(null);
    setBackupStatus(null);
  }, [visible]);

  const exportBackup = async () => {
    if (backupBusy) return;
    setBackupStatus(null);
    if (backupPass.length < 8) {
      setBackupStatus({ tone: "error", message: "Use a passphrase of at least 8 characters." });
      return;
    }
    if (backupPass !== backupConfirm) {
      setBackupStatus({ tone: "error", message: "Passphrases do not match." });
      return;
    }
    setBackupBusy("export");
    try {
      const backupText = await exportVyzuBackup(backupPass);
      const filename = vyzuBackupFilename();
      if (Platform.OS === "web" && typeof document !== "undefined") {
        const blob = new Blob([backupText], { type: VYZU_BACKUP_MIME });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = filename;
        anchor.rel = "noopener";
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setBackupStatus({ tone: "ok", message: `Encrypted backup downloaded (${filename}). Keep this passphrase safe — it cannot be recovered.` });
      } else {
        setBackupStatus({ tone: "error", message: "Backup download is available on Vyzu Web. Your encrypted local vault is still active on this device." });
      }
      setBackupPass("");
      setBackupConfirm("");
      onNotice("Encrypted backup ready.");
    } catch (error) {
      setBackupStatus({ tone: "error", message: error instanceof Error ? error.message : "Could not export backup." });
    } finally {
      setBackupBusy(null);
    }
  };

  const pickBackupFile = () =>
    new Promise<{ name: string; text: string } | null>((resolve) => {
      if (typeof document === "undefined") {
        resolve(null);
        return;
      }
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".vyzu,application/json,text/plain";
      input.style.display = "none";
      let settled = false;
      const finish = (value: { name: string; text: string } | null) => {
        if (settled) return;
        settled = true;
        input.remove();
        resolve(value);
      };
      input.onchange = () => {
        const chosen = input.files?.[0];
        if (!chosen) {
          finish(null);
          return;
        }
        void chosen.text()
          .then((text) => finish({ name: chosen.name, text }))
          .catch(() => finish(null));
      };
      document.body.appendChild(input);
      input.click();
    });

  const restoreBackup = async () => {
    if (backupBusy) return;
    setBackupStatus(null);
    if (!restorePass) {
      setBackupStatus({ tone: "error", message: "Enter the backup passphrase first." });
      return;
    }
    if (Platform.OS !== "web") {
      setBackupStatus({ tone: "error", message: "Backup file restore is available on Vyzu Web. Your encrypted local vault is still active on this device." });
      return;
    }
    const file = await pickBackupFile();
    if (!file) return;
    setBackupBusy("restore");
    try {
      const snapshot = await parseVyzuBackup(file.text, restorePass);
      // The server-validated account is authoritative; a backup can never claim another account.
      const backupOwnerId = snapshot.ownerId ?? snapshot.profile?.id ?? null;
      if (user && backupOwnerId && backupOwnerId !== user.id) {
        throw new Error("This backup belongs to a different Vyzu account. Sign in to that account first.");
      }
      await applyRestoredVault(snapshot);
      setRestorePass("");
      const chats = snapshot.conversations.length;
      const notesCount = snapshot.notes.length;
      setBackupStatus({
        tone: "ok",
        message: `Restored ${file.name}: ${chats} chat${chats === 1 ? "" : "s"}, ${notesCount} note${notesCount === 1 ? "" : "s"} and encrypted settings.`
      });
      onNotice("Backup restored to your local vault.");
    } catch (error) {
      setBackupStatus({ tone: "error", message: error instanceof Error ? error.message : "Could not restore backup." });
    } finally {
      setBackupBusy(null);
    }
  };

  const saveModelUrl = () => {
    update({ localModelUrl: modelDraft.trim() });
    onNotice(modelDraft.trim() ? "Local model hook saved. AI Helper will try it first, then fall back on-device." : "Using the built-in on-device summarizer only.");
  };

  const changeLimit = (delta: number) => {
    const next = Math.min(200, Math.max(5, prefs.reelsDailyLimit + delta));
    update({ reelsDailyLimit: next });
  };

  // Wipes on-device taste weights + locally hidden reported items (local vault only).
  const resetTaste = async () => {
    if (tasteResetting) return;
    setTasteResetting(true);
    try {
      await resetVaultTaste();
      onNotice("My Taste reset — on-device weights and locally hidden items cleared.");
    } catch {
      onNotice("Could not reset your taste on this device. Try again.");
    } finally {
      setTasteResetting(false);
    }
  };

  const e2eeStatus = !authenticated
    ? "Sign in to create your device key. Private keys stay in this browser only."
    : identityNote || (user?.e2eePublicKey
      ? "Your public key is published. 1:1 Vyzu chats are encrypted in this browser before sending."
      : "A browser keypair is created automatically when you open Inbox (ECDH P-256).");

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <View style={styles.overlay}>
        <Pressable onPress={onClose} style={StyleSheet.absoluteFill} accessibilityLabel="Dismiss settings" />
        <GlassSurface intensity={38} style={[styles.sheet, { maxHeight: Math.min(height * 0.92, 860), width: Math.min(width - 16, 680) }]}>
          <View style={styles.handle} />
          <View style={styles.header}>
            <View style={{ flex: 1 }}>
              <Text style={styles.overline}>SETTINGS</Text>
              <Text style={styles.title}>Comfort & Privacy Lab</Text>
              <Text style={styles.subtitle}>Tune how Vyzu looks, feels and protects you.</Text>
              {authenticated ? <View style={styles.headerNumber}><NumberBadge user={user} showNote /></View> : null}
            </View>
            <Pressable accessibilityLabel="Close settings" onPress={onClose} style={styles.close}>
              <Ionicons name="close" size={19} color={colors.textMuted} />
            </Pressable>
          </View>
          <ScrollView style={[styles.settingsScroll, webVerticalScrollStyle]} showsVerticalScrollIndicator contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">

            <Text style={styles.sectionLabel}>THEME</Text>
            <View style={styles.themeGrid}>
              {themeMeta.map((theme) => {
                const active = prefs.theme === theme.id;
                return (
                  <Pressable key={theme.id} onPress={() => update({ theme: theme.id })} style={[styles.themeCard, active && styles.themeCardActive]} accessibilityRole="button" accessibilityState={{ selected: active }}>
                    <View style={styles.themeSwatchRow}>
                      {theme.swatch.map((swatch) => <View key={swatch} style={[styles.themeSwatch, { backgroundColor: swatch }]} />)}
                    </View>
                    <Text style={[styles.themeLabel, active && { color: colors.violetLight }]}>{theme.label}</Text>
                    <Text style={styles.themeHint}>{theme.hint}</Text>
                    {active ? <Ionicons name="checkmark-circle" size={16} color={colors.violetLight} style={styles.themeCheck} /> : null}
                  </Pressable>
                );
              })}
            </View>

            <Text style={styles.sectionLabel}>DENSITY</Text>
            <View style={styles.segmentRow}>
              {DENSITIES.map((item) => {
                const active = prefs.density === item.id;
                return (
                  <Pressable key={item.id} onPress={() => update({ density: item.id })} style={[styles.segment, active && styles.segmentActive]}>
                    <Text style={[styles.segmentText, active && { color: colors.text }]}>{item.label}</Text>
                  </Pressable>
                );
              })}
            </View>

            <Text style={styles.sectionLabel}>TEXT SIZE</Text>
            <View style={styles.card}>
              <FontSizeSlider value={prefs.fontSize} onChange={(fontSize) => update({ fontSize })} />
              <Text style={[styles.previewText, { fontSize: prefs.fontSize, lineHeight: Math.round(prefs.fontSize * 1.5) }]}>
                A kinder corner of the internet. This is how your messages and captions will read.
              </Text>
            </View>

            <Text style={styles.sectionLabel}>HIDE OPTIONAL TABS</Text>
            <View style={styles.card}>
              {HIDDEN_TAB_OPTIONS.map((option, index) => (
                <View key={option.id} style={index > 0 ? styles.divider : undefined}>
                  <RowSwitch
                    icon={option.icon}
                    title={`Hide ${option.label}`}
                    hint={option.hint}
                    value={prefs.hiddenTabs[option.id]}
                    onValueChange={() => toggleHiddenTab(option.id)}
                  />
                </View>
              ))}
              <Text style={styles.footnote}>You can always bring a tab back from here. Home, Create, Inbox and the More drawer stay visible.</Text>
            </View>

            <Text style={styles.sectionLabel}>MESSAGE SEND MODE</Text>
            <View style={styles.segmentRow}>
              {SEND_MODES.map((item) => {
                const active = prefs.sendMode === item.id;
                return (
                  <Pressable key={item.id} onPress={() => update({ sendMode: item.id })} style={[styles.segment, active && styles.segmentActive]}>
                    <Text style={[styles.segmentText, active && { color: colors.text }]}>{item.label}</Text>
                  </Pressable>
                );
              })}
            </View>
            <Text style={styles.footnote}>{SEND_MODES.find((item) => item.id === prefs.sendMode)?.hint}</Text>

            <Text style={styles.sectionLabel}>REELS · ANTI-ADDICTION</Text>
            <View style={styles.card}>
              <RowSwitch
                icon="play-skip-forward-outline"
                title="Auto-scroll Reels"
                hint="Off by default. When on, Reels gently advance every 15 seconds while you watch."
                value={prefs.reelsAutoScroll}
                onValueChange={(reelsAutoScroll) => update({ reelsAutoScroll })}
              />
              <View style={styles.divider}>
                <View style={styles.row}>
                  <Ionicons name="hourglass-outline" size={17} color={colors.violetLight} style={{ marginTop: 2 }} />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.rowTitle}>Daily Reels limit</Text>
                    <Text style={styles.rowHint}>You choose how many unique Reels to watch each day. Today: {prefs.reelDayCount}/{prefs.reelsDailyLimit}. Resets at midnight on this device.</Text>
                  </View>
                  <View style={styles.stepper}>
                    <Pressable accessibilityLabel="Lower daily limit" onPress={() => changeLimit(-5)} style={styles.stepperButton}><Ionicons name="remove" size={15} color={colors.text} /></Pressable>
                    <Text style={styles.stepperValue}>{prefs.reelsDailyLimit}</Text>
                    <Pressable accessibilityLabel="Raise daily limit" onPress={() => changeLimit(5)} style={styles.stepperButton}><Ionicons name="add" size={15} color={colors.text} /></Pressable>
                  </View>
                </View>
              </View>
              <Text style={styles.footnote}>Guests still get the server-enforced preview of 20 Reels before signing in.</Text>
            </View>

            <Text style={styles.sectionLabel}>COMFORT · DATA & AMBIENT MOTION</Text>
            <View style={styles.card}>
              <RowSwitch
                icon="cloud-offline-outline"
                title="Data-Saver Media"
                hint={prefs.dataSaver
                  ? "On. Heavy images, thumbnails and embeds wait for a tap before loading, and the ambient background is paused."
                  : "Off. Turn on to defer heavy images, thumbnails and embeds until you tap them. Also pauses ambient motion."}
                value={prefs.dataSaver}
                onValueChange={(dataSaver) => {
                  update({ dataSaver });
                  onNotice(dataSaver ? "Data-Saver Media is on — heavy media loads on tap." : "Data-Saver Media is off.");
                }}
              />
              <View style={styles.divider}>
                <RowSwitch
                  icon="moon-outline"
                  title="Ambient Motion"
                  hint="Off by default on phones and whenever your device asks for reduced motion. On desktop web, adds a quiet starfield and fireflies that drift toward your cursor — it never blocks clicks or typing."
                  value={prefs.ambientMotion}
                  onValueChange={(ambientMotion) => update({ ambientMotion })}
                />
              </View>
              <Text style={styles.footnote}>Ambient Motion respects your system’s “reduce motion” setting and pauses automatically when this tab is hidden or Data-Saver Media is on.</Text>
            </View>

            <Text style={styles.sectionLabel}>PRIVACY · WHAT STAYS ON YOUR DEVICE</Text>
            <View style={styles.card}>
              <View style={styles.boundaryRow}>
                <View style={styles.boundaryBadgeLocal}><Ionicons name="lock-closed-outline" size={12} color={colors.cyan} /><Text style={styles.boundaryBadgeLocalText}>STRICTLY LOCAL</Text></View>
                <Text style={styles.boundaryCopy}>Encrypted with AES-GCM-256 in your local vault before anything is written: messages and drafts mirrored to the vault, Saved Vault notes, preferences, saved external bookmarks, muted authors, hidden cards and your cached profile snapshot. Your private Recommendation Engine (taste weights plus tiny ~200-byte Watched &amp; Saved video pointers — never video bytes, stream blobs or OTPs) lives only here and is never uploaded. External Reels and PeerTube videos are streamed in place, never downloaded, and inactive players unmount immediately. Mute, Hide, Not interested and Reset My Taste never leave this device.</Text>
              </View>
              <View style={styles.divider}>
                <View style={styles.boundaryBadgeServer}><Ionicons name="cloud-outline" size={12} color={colors.violetLight} /><Text style={styles.boundaryBadgeServerText}>ON VYZU SERVERS</Text></View>
                <Text style={styles.boundaryCopy}>What’s needed to run your account: your @username, display name and email, Permanent Number (PN), age tier (not your birth date), posts you publish, reactions and comments, moderation reports, and delivery metadata for messages sent to other people. No ad tracking, no contact scraping, no phone sharing without opt-in.</Text>
              </View>
              <View style={styles.divider}>
                <View style={styles.safetyBox}>
                  <View style={styles.e2eeHead}>
                    <Ionicons name="shield-checkmark" size={15} color={colors.green} />
                    <Text style={styles.e2eeTitle}>Child Safety · Zero-NSFW</Text>
                  </View>
                  <Text style={styles.e2eeCopy}>Vyzu is not for sexual content involving minors — ever. Zero-NSFW is the default: external feeds are server-filtered before they reach you, and any card can be reported, muted or hidden in one tap. Reports go to moderation; Mute and Hide are instant and local.</Text>
                </View>
              </View>
              <View style={styles.divider}>
                <View style={styles.row}>
                  <Ionicons name="sparkles-outline" size={17} color={colors.violetLight} style={{ marginTop: 2 }} />
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.rowTitle}>Private Recommendation Engine · 100% on-device</Text>
                    <Text style={styles.rowHint}>“For You” re-ranks Home and Reels right here on this device with 70% taste match + 30% fresh safe discovery. Signals: Like +3, Save +2, Open/Play +2, Quick skip / Not interested / Hide −4, Report −10, with gentle time decay. Zero-NSFW and your AgeTier always override taste. Nothing is uploaded and there is no ad profile.</Text>
                  </View>
                </View>
                <Pressable
                  onPress={() => void resetTaste()}
                  disabled={tasteResetting}
                  style={[styles.tasteResetButton, tasteResetting && { opacity: 0.55 }]}
                  accessibilityRole="button"
                  accessibilityLabel="Reset My Taste — clear on-device taste weights and locally hidden items"
                >
                  <Ionicons name="refresh-outline" size={14} color={colors.violetLight} />
                  <Text style={styles.tasteResetText}>{tasteResetting ? "Resetting…" : "Reset My Taste"}</Text>
                </Pressable>
                <Text style={styles.footnote}>Clears every local taste weight and locally hidden reported item. Switches both Home and Reels back to an untouched “For You”. Your device stays signed in; nothing is sent to Vyzu servers.</Text>
              </View>
            </View>

            <Text style={styles.sectionLabel}>LOCAL VAULT & BACKUP</Text>
            <View style={styles.card}>
              <View style={styles.vaultHead}>
                <View style={styles.vaultIcon}>
                  <Ionicons name="shield-checkmark-outline" size={17} color={colors.cyan} />
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={styles.rowTitle}>Encrypted local vault</Text>
                  <Text style={styles.rowHint}>Messages, drafts, Saved Vault notes, preferences and your @username profile snapshot are encrypted with AES-GCM-256 before local writes, so cached data is unreadable raw text. Authentication stays server-validated.</Text>
                  <Text style={styles.vaultWebNote}>On web browsers, Vyzu stores the encrypted vault automatically in the browser’s private IndexedDB — no system folder-permission popup is needed.</Text>
                  <Text style={styles.vaultStatusText}>{vaultUpdatedAt ? `Active · last mirrored ${new Date(vaultUpdatedAt).toLocaleString()}` : "Active · waiting for your first sync"}</Text>
                </View>
              </View>

              <View style={styles.divider}>
                <Text style={styles.rowTitle}>Export Encrypted Backup (.vyzu)</Text>
                <Text style={styles.rowHint}>Choose a passphrase. Vyzu derives a key with PBKDF2, encrypts your local vault with AES-GCM and downloads one unreadable .vyzu file — zero server storage.</Text>
                <View style={styles.backupInputRow}>
                  <TextInput
                    value={backupPass}
                    onChangeText={setBackupPass}
                    placeholder="Passphrase (min 8 characters)"
                    placeholderTextColor={colors.textQuiet}
                    secureTextEntry
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={styles.backupInput}
                    accessibilityLabel="Backup passphrase"
                  />
                  <TextInput
                    value={backupConfirm}
                    onChangeText={setBackupConfirm}
                    placeholder="Confirm passphrase"
                    placeholderTextColor={colors.textQuiet}
                    secureTextEntry
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={styles.backupInput}
                    accessibilityLabel="Confirm backup passphrase"
                  />
                </View>
                <Pressable
                  onPress={() => void exportBackup()}
                  disabled={backupBusy !== null}
                  accessibilityRole="button"
                  accessibilityLabel="Export encrypted backup"
                  style={[styles.backupButton, backupBusy !== null && styles.backupButtonDisabled]}
                >
                  <Ionicons name="download-outline" size={14} color="#FFFFFF" />
                  <Text style={styles.backupButtonText}>{backupBusy === "export" ? "Encrypting…" : "Export Encrypted Backup (.vyzu)"}</Text>
                </Pressable>
              </View>

              <View style={styles.divider}>
                <Text style={styles.rowTitle}>Restore from Backup (.vyzu)</Text>
                <Text style={styles.rowHint}>Works on a new phone or after a fresh database. Pick your .vyzu file, enter its passphrase, and restore chats, notes and settings into the encrypted local vault.</Text>
                <View style={styles.backupInputRow}>
                  <TextInput
                    value={restorePass}
                    onChangeText={setRestorePass}
                    placeholder="Backup passphrase"
                    placeholderTextColor={colors.textQuiet}
                    secureTextEntry
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={styles.backupInput}
                    accessibilityLabel="Restore passphrase"
                  />
                </View>
                <Pressable
                  onPress={() => void restoreBackup()}
                  disabled={backupBusy !== null}
                  accessibilityRole="button"
                  accessibilityLabel="Restore from backup"
                  style={[styles.backupButton, styles.restoreButton, backupBusy !== null && styles.backupButtonDisabled]}
                >
                  <Ionicons name="cloud-upload-outline" size={14} color={colors.text} />
                  <Text style={[styles.backupButtonText, { color: colors.text }]}>{backupBusy === "restore" ? "Decrypting…" : "Restore from Backup (.vyzu)"}</Text>
                </Pressable>
              </View>

              {backupStatus ? (
                <View
                  style={[
                    styles.backupStatus,
                    {
                      borderColor: backupStatus.tone === "ok" ? "rgba(52,211,153,0.35)" : "rgba(251,113,133,0.35)",
                      backgroundColor: backupStatus.tone === "ok" ? "rgba(52,211,153,0.08)" : "rgba(251,113,133,0.08)"
                    }
                  ]}
                >
                  <Ionicons
                    name={backupStatus.tone === "ok" ? "checkmark-circle-outline" : "alert-circle-outline"}
                    size={14}
                    color={backupStatus.tone === "ok" ? colors.green : colors.rose}
                    style={{ marginTop: 1 }}
                  />
                  <Text style={[styles.backupStatusText, { color: backupStatus.tone === "ok" ? colors.green : colors.rose }]}>{backupStatus.message}</Text>
                </View>
              ) : null}
              <Text style={styles.footnote}>Never share your passphrase. Backup files are unreadable without it, and restoring never bypasses server sign-in.</Text>
            </View>

            <Text style={styles.sectionLabel}>PRIVACY & E2EE</Text>
            <View style={styles.card}>
              <RowSwitch
                icon="phone-portrait-outline"
                title="Show phone number on profile"
                hint={prefs.sharePhone ? "Phone is visible on your profile, alongside your @username." : "Off by default. Your @username is your public identity; phone and contact book are never scraped."}
                value={prefs.sharePhone}
                onValueChange={(sharePhone) => update({ sharePhone })}
              />
              <View style={styles.divider}>
                <View style={styles.e2eeBox}>
                  <View style={styles.e2eeHead}>
                    <Ionicons name="lock-closed" size={15} color={colors.cyan} />
                    <Text style={styles.e2eeTitle}>End-to-end encrypted 1:1 chats</Text>
                    <View style={styles.e2eeBadge}><Text style={styles.e2eeBadgeText}>ECDH P-256 · AES-GCM</Text></View>
                  </View>
                  <Text style={styles.e2eeCopy}>{e2eeStatus}</Text>
                  <Text style={styles.e2eeCopy}>Minimal metadata: no ad tracking, no contact scraping, no phone sharing without opt-in.</Text>
                  {authenticated ? (
                    <Pressable onPress={() => setIdentityNote("Open Inbox to refresh your browser identity key.")} style={styles.linkRow}>
                      <Ionicons name="key-outline" size={13} color={colors.violetLight} />
                      <Text style={styles.linkText}>Keys are per browser · {user?.username ? `@${user.username}` : "your account"}</Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>
            </View>

            <Text style={styles.sectionLabel}>AI HELPER · OPT-IN & LOCAL</Text>
            <View style={styles.card}>
              <RowSwitch
                icon="sparkles-outline"
                title="Enable AI Helper"
                hint="Off by default. Adds a subtle pill in Inbox to summarize unread messages on-device."
                value={prefs.aiEnabled}
                onValueChange={(aiEnabled) => { update({ aiEnabled }); onNotice(aiEnabled ? "AI Helper is on — look for the ✦ pill in Inbox." : "AI Helper is off."); }}
              />
              <View style={styles.divider}>
                <Text style={styles.rowTitle}>Optional local model endpoint</Text>
                <Text style={styles.rowHint}>OpenAI-compatible URL you host yourself (e.g. http://localhost:11434/v1). Leave blank to use only the built-in extractive summarizer.</Text>
                <View style={styles.modelRow}>
                  <TextInput
                    value={modelDraft}
                    onChangeText={setModelDraft}
                    placeholder="http://localhost:11434/v1/chat/completions"
                    placeholderTextColor={colors.textQuiet}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={styles.modelInput}
                  />
                  <Pressable onPress={saveModelUrl} style={styles.modelSave}><Text style={styles.modelSaveText}>Save</Text></Pressable>
                </View>
                <Text style={styles.footnote}>{prefs.localModelUrl ? `Active hook: ${prefs.localModelUrl}` : "Active: on-device extractive summarizer (no network)."}</Text>
              </View>
              <View style={styles.divider}>
                <Text style={styles.rowTitle}>Voice transcription</Text>
                <Text style={styles.rowHint}>Uses your browser's speech engine (on-device where available, otherwise browser-processed). No audio is sent to Vyzu or paid APIs.</Text>
                <View style={styles.langRow}>
                  {SPEECH_LANGS.map((lang) => (
                    <View key={lang.id} style={styles.langChip}>
                      <Ionicons name="mic-outline" size={12} color={colors.cyan} />
                      <Text style={styles.langChipText}>{lang.label}</Text>
                    </View>
                  ))}
                </View>
              </View>
            </View>

            <View style={styles.footerRow}>
              <Pressable onPress={() => { reset(); setModelDraft(""); onNotice("Comfort & Privacy settings reset to defaults."); }} style={styles.resetButton}>
                <Ionicons name="refresh-outline" size={15} color={colors.textMuted} />
                <Text style={styles.resetText}>Reset to defaults</Text>
              </Pressable>
              <AppButton title="Done" onPress={onClose} style={{ minWidth: 120 }} />
            </View>
            <View style={{ height: Platform.OS === "ios" ? 16 : 6 }} />
          </ScrollView>
        </GlassSurface>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, backgroundColor: "rgba(0,0,0,0.72)", justifyContent: "flex-end", alignItems: "center" },
  sheet: { borderTopLeftRadius: 28, borderTopRightRadius: 28, paddingHorizontal: 18, paddingBottom: 10, alignSelf: "center", maxWidth: "100%" },
  settingsScroll: { flex: 1, minHeight: 0, width: "100%" },
  handle: { width: 39, height: 4, borderRadius: 3, backgroundColor: "#484852", alignSelf: "center", marginTop: 9, marginBottom: 14 },
  header: { flexDirection: "row", alignItems: "center", gap: 10, marginBottom: 8 },
  overline: { color: colors.textQuiet, fontSize: 8, letterSpacing: 1.4, fontWeight: "700", marginBottom: 3 },
  title: { color: colors.text, fontSize: 21, fontWeight: "800", letterSpacing: -0.5 },
  subtitle: { color: colors.textMuted, fontSize: 10, marginTop: 4 },
  headerNumber: { marginTop: 7 },
  close: { width: 34, height: 34, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: colors.surfaceElevated },
  content: { paddingBottom: 14 },
  sectionLabel: { color: colors.textQuiet, fontSize: 8, letterSpacing: 1.3, fontWeight: "800", marginTop: 18, marginBottom: 8 },
  themeGrid: { flexDirection: "row", gap: 8, flexWrap: "wrap" },
  themeCard: { flex: 1, minWidth: 150, padding: 11, borderRadius: 15, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  themeCardActive: { borderColor: colors.violetLight, backgroundColor: "rgba(124,58,237,0.10)" },
  themeSwatchRow: { flexDirection: "row", gap: 4, marginBottom: 8 },
  themeSwatch: { width: 22, height: 22, borderRadius: 8, borderWidth: 1, borderColor: colors.borderStrong },
  themeLabel: { color: colors.text, fontSize: 11, fontWeight: "700" },
  themeHint: { color: colors.textQuiet, fontSize: 9, marginTop: 3, lineHeight: 13 },
  themeCheck: { position: "absolute", top: 9, right: 9 },
  segmentRow: { flexDirection: "row", gap: 6, flexWrap: "wrap" },
  segment: { flex: 1, minWidth: 92, minHeight: 36, paddingHorizontal: 10, alignItems: "center", justifyContent: "center", borderRadius: 11, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  segmentActive: { backgroundColor: "rgba(124,58,237,0.18)", borderColor: "rgba(167,139,250,0.45)" },
  segmentText: { color: colors.textMuted, fontSize: 10, fontWeight: "700" },
  card: { padding: 12, borderRadius: 16, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, gap: 2 },
  row: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 6 },
  rowTitle: { color: colors.text, fontSize: 11, fontWeight: "700" },
  rowHint: { color: colors.textMuted, fontSize: 9.5, lineHeight: 14, marginTop: 3 },
  divider: { borderTopWidth: 1, borderTopColor: colors.border, marginTop: 6, paddingTop: 6 },
  footnote: { color: colors.textQuiet, fontSize: 9, lineHeight: 13, marginTop: 6 },
  sliderWrap: { flexDirection: "row", alignItems: "center", gap: 9 },
  sliderStep: { width: 34, height: 30, borderRadius: 10, alignItems: "center", justifyContent: "center", backgroundColor: colors.surfaceElevated, borderWidth: 1, borderColor: colors.border },
  sliderStepText: { color: colors.text, fontSize: 10, fontWeight: "800" },
  sliderTrackRow: { flex: 1, justifyContent: "center" },
  sliderTrack: { height: 4, borderRadius: 3, backgroundColor: colors.surfaceElevated, overflow: "hidden" },
  sliderFill: { height: "100%", backgroundColor: colors.violet },
  sliderTicks: { flexDirection: "row", justifyContent: "space-between", marginTop: 5 },
  sliderTickHit: { paddingVertical: 4, paddingHorizontal: 6 },
  sliderTick: { width: 6, height: 6, borderRadius: 3, backgroundColor: colors.borderStrong },
  sliderTickActive: { backgroundColor: colors.violetLight },
  sliderValue: { color: colors.violetLight, fontSize: 10, fontWeight: "800", minWidth: 32, textAlign: "right" },
  previewText: { color: colors.text, marginTop: 11 },
  e2eeBox: { padding: 10, borderRadius: 12, backgroundColor: "rgba(6,182,212,0.07)", borderWidth: 1, borderColor: "rgba(6,182,212,0.2)", gap: 5 },
  e2eeHead: { flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" },
  e2eeTitle: { color: colors.text, fontSize: 11, fontWeight: "700" },
  e2eeBadge: { paddingHorizontal: 7, paddingVertical: 3, borderRadius: 99, backgroundColor: "rgba(6,182,212,0.14)" },
  e2eeBadgeText: { color: colors.cyan, fontSize: 8, fontWeight: "800", letterSpacing: 0.4 },
  e2eeCopy: { color: colors.textMuted, fontSize: 9.5, lineHeight: 14 },
  linkRow: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 2 },
  linkText: { color: colors.violetLight, fontSize: 9.5, fontWeight: "600" },
  modelRow: { flexDirection: "row", alignItems: "center", gap: 8, marginTop: 8 },
  modelInput: { flex: 1, height: 38, borderRadius: 11, backgroundColor: colors.surfaceElevated, borderWidth: 1, borderColor: colors.border, paddingHorizontal: 10, color: colors.text, fontSize: 10 },
  modelSave: { height: 38, paddingHorizontal: 14, borderRadius: 11, alignItems: "center", justifyContent: "center", backgroundColor: colors.violet },
  modelSaveText: { color: "#FFFFFF", fontSize: 10, fontWeight: "800" },
  langRow: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 8 },
  langChip: { flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 8, paddingVertical: 5, borderRadius: 99, backgroundColor: colors.surfaceElevated, borderWidth: 1, borderColor: colors.border },
  langChipText: { color: colors.textMuted, fontSize: 9, fontWeight: "600" },
  footerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: 18, gap: 10 },
  resetButton: { flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 10, paddingHorizontal: 6 },
  resetText: { color: colors.textMuted, fontSize: 10, fontWeight: "700" },
  stepper: { flexDirection: "row", alignItems: "center", gap: 6 },
  stepperButton: { width: 28, height: 28, borderRadius: 9, alignItems: "center", justifyContent: "center", backgroundColor: colors.surfaceElevated, borderWidth: 1, borderColor: colors.border },
  stepperValue: { color: colors.text, fontSize: 11, fontWeight: "800", minWidth: 26, textAlign: "center" },
  vaultHead: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  vaultIcon: { width: 32, height: 32, borderRadius: 10, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(6,182,212,0.12)", borderWidth: 1, borderColor: "rgba(6,182,212,0.24)" },
  vaultStatusText: { color: colors.cyan, fontSize: 9, lineHeight: 13, marginTop: 6, fontWeight: "700" },
  vaultWebNote: { color: colors.textQuiet, fontSize: 9, lineHeight: 14, marginTop: 6 },
  backupInputRow: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 8 },
  backupInput: { flex: 1, minWidth: 140, height: 38, borderRadius: 11, backgroundColor: colors.surfaceElevated, borderWidth: 1, borderColor: colors.border, paddingHorizontal: 10, color: colors.text, fontSize: 10 },
  backupButton: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 7, minHeight: 38, paddingHorizontal: 12, borderRadius: 11, backgroundColor: colors.violet, marginTop: 9, alignSelf: "flex-start" },
  restoreButton: { backgroundColor: colors.surfaceElevated, borderWidth: 1, borderColor: colors.borderStrong },
  backupButtonDisabled: { opacity: 0.55 },
  backupButtonText: { color: "#FFFFFF", fontSize: 10, fontWeight: "800" },
  backupStatus: { flexDirection: "row", alignItems: "flex-start", gap: 7, borderRadius: 11, borderWidth: 1, padding: 9, marginTop: 10 },
  backupStatusText: { flex: 1, fontSize: 9.5, lineHeight: 14, fontWeight: "600" },
  boundaryRow: { gap: 6 },
  boundaryBadgeLocal: { flexDirection: "row", alignItems: "center", gap: 5, alignSelf: "flex-start", paddingHorizontal: 8, paddingVertical: 4, borderRadius: 99, backgroundColor: "rgba(6,182,212,0.12)", borderWidth: 1, borderColor: "rgba(6,182,212,0.24)" },
  boundaryBadgeLocalText: { color: colors.cyan, fontSize: 8, fontWeight: "800", letterSpacing: 0.5 },
  boundaryBadgeServer: { flexDirection: "row", alignItems: "center", gap: 5, alignSelf: "flex-start", paddingHorizontal: 8, paddingVertical: 4, borderRadius: 99, backgroundColor: "rgba(124,58,237,0.12)", borderWidth: 1, borderColor: "rgba(167,139,250,0.24)" },
  boundaryBadgeServerText: { color: colors.violetLight, fontSize: 8, fontWeight: "800", letterSpacing: 0.5 },
  boundaryCopy: { color: colors.textMuted, fontSize: 9.5, lineHeight: 14 },
  safetyBox: { padding: 10, borderRadius: 12, backgroundColor: "rgba(52,211,153,0.06)", borderWidth: 1, borderColor: "rgba(52,211,153,0.2)", gap: 5 },
  tasteResetButton: { flexDirection: "row", alignItems: "center", gap: 7, alignSelf: "flex-start", marginTop: 10, paddingHorizontal: 12, minHeight: 36, borderRadius: 11, backgroundColor: "rgba(124,58,237,0.14)", borderWidth: 1, borderColor: "rgba(167,139,250,0.34)" },
  tasteResetText: { color: colors.text, fontSize: 10, fontWeight: "800" }
});
