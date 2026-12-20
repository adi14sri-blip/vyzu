import { useEffect, useState } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { LinearGradient } from "expo-linear-gradient";
import { AppButton } from "../components/Primitives";
import { ApiError, verifyAge, type AgeTier, type UserProfile } from "../services/api";
import { colors, radius } from "../theme/tokens";

const MIN_BIRTH_YEAR = 1900;

/**
 * Privacy-minimal age gate. Collects only a birth year, sends only that year,
 * and reflects the server-computed age tier. Under-13 accounts get a friendly
 * restricted explanation instead of PeerTube content.
 */
export function AgeVerifierModal({
  visible,
  currentTier,
  authenticated = true,
  onSignIn,
  onClose,
  onVerified
}: {
  visible: boolean;
  currentTier?: AgeTier | null;
  authenticated?: boolean;
  onSignIn?: () => void;
  onClose: () => void;
  onVerified: (profile: UserProfile) => void;
}) {
  const [birthYear, setBirthYear] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [restricted, setRestricted] = useState(currentTier === "UNDER_13");

  useEffect(() => {
    if (!visible) return;
    setBirthYear("");
    setError("");
    setBusy(false);
    setRestricted(currentTier === "UNDER_13");
  }, [visible, currentTier]);

  const currentYear = new Date().getFullYear();
  const previewMode = !authenticated;

  const submit = async () => {
    if (busy) return;
    setError("");
    const trimmed = birthYear.trim();
    if (!/^\d{4}$/.test(trimmed)) {
      setError(`Enter a 4-digit birth year between ${MIN_BIRTH_YEAR} and ${currentYear}.`);
      return;
    }
    const year = Number(trimmed);
    if (year < MIN_BIRTH_YEAR || year > currentYear) {
      setError(`Enter a birth year between ${MIN_BIRTH_YEAR} and ${currentYear}.`);
      return;
    }
    setBusy(true);
    try {
      const result = await verifyAge(year);
      onVerified(result.profile);
      if (result.ageTier === "UNDER_13") {
        setRestricted(true);
      } else {
        onClose();
      }
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "AGE_TIER_LOCKED") {
        setError("Your age group was verified recently and can’t be changed yet. Try again later.");
      } else {
        setError(cause instanceof Error ? cause.message : "Could not verify your age group. Please try again.");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={styles.overlay}>
        <Pressable onPress={onClose} style={StyleSheet.absoluteFill} accessibilityLabel="Dismiss age verification" />
        <View style={styles.cardWrap} pointerEvents="box-none">
          <LinearGradient colors={["#1B1038", "#111827", "#09090B"]} style={styles.card}>
            <View style={styles.glow} pointerEvents="none" />
            <View style={styles.headerRow}>
              <View style={styles.iconWrap}>
                <Ionicons
                  name={previewMode ? "lock-closed-outline" : restricted ? "shield-checkmark-outline" : "lock-closed-outline"}
                  size={22}
                  color={restricted && !previewMode ? colors.amber : colors.cyan}
                />
              </View>
              <Pressable onPress={onClose} style={styles.closeButton} accessibilityLabel="Close age verification">
                <Ionicons name="close" size={18} color="rgba(255,255,255,0.7)" />
              </Pressable>
            </View>

            {previewMode ? (
              <>
                <Text style={styles.title}>Verify your age to unlock PeerTube</Text>
                <Text style={styles.copy}>
                  You’re in Preview mode. Sign in to verify your age group, save it to your account and unlock live PeerTube videos.
                  Or keep browsing Reels in strict safe-only mode — zero sexual or NSFW content.
                </Text>
                <Text style={styles.privacyNote}>
                  Only your age group is used to filter content; we never ask for IDs or share this
                </Text>
                <AppButton
                  title="Sign in to verify age"
                  onPress={() => { onClose(); onSignIn?.(); }}
                  style={styles.submitButton}
                />
                <AppButton
                  title="Continue safe-only preview"
                  variant="secondary"
                  onPress={onClose}
                  style={styles.submitButton}
                />
              </>
            ) : restricted ? (
              <>
                <Text style={styles.title}>PeerTube is off for under-13 accounts</Text>
                <Text style={styles.copy}>
                  Thanks for telling us. Vyzu keeps PeerTube videos and similar external content off for under-13 accounts.
                  Your regular Vyzu Reels stay available with safe filters.
                </Text>
                <Text style={styles.privacyNote}>
                  Only your age group is used to filter content; we never ask for IDs or share this
                </Text>
                <AppButton title="Got it" onPress={onClose} style={styles.submitButton} />
              </>
            ) : (
              <>
                <Text style={styles.title}>Confirm your age group</Text>
                <Text style={styles.copy}>
                  PeerTube is a free, open video source. We use just your birth year to choose the right safety filters.
                </Text>
                <View style={styles.fieldWrap}>
                  <Text style={styles.fieldLabel}>Birth year</Text>
                  <TextInput
                    value={birthYear}
                    onChangeText={(value) => {
                      setBirthYear(value.replace(/[^0-9]/g, "").slice(0, 4));
                      if (error) setError("");
                    }}
                    onSubmitEditing={() => { void submit(); }}
                    placeholder={`e.g. ${currentYear - 25}`}
                    placeholderTextColor="rgba(255,255,255,0.35)"
                    keyboardType="number-pad"
                    maxLength={4}
                    editable={!busy}
                    returnKeyType="done"
                    accessibilityLabel="Birth year"
                    style={styles.input}
                  />
                </View>
                {error ? (
                  <View style={styles.errorRow}>
                    <Ionicons name="alert-circle-outline" size={14} color="#FDA4AF" />
                    <Text style={styles.errorText}>{error}</Text>
                  </View>
                ) : null}
                <Text style={styles.privacyNote}>
                  Only your age group is used to filter content; we never ask for IDs or share this
                </Text>
                <AppButton
                  title={busy ? "Checking…" : "Continue"}
                  onPress={() => { void submit(); }}
                  disabled={busy || !birthYear}
                  loading={busy}
                  style={styles.submitButton}
                />
                <Pressable onPress={onClose} style={styles.laterButton} accessibilityLabel="Maybe later">
                  <Text style={styles.laterText}>Maybe later — safe defaults stay on</Text>
                </Pressable>
              </>
            )}
          </LinearGradient>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, alignItems: "center", justifyContent: "center", padding: 18, backgroundColor: "rgba(4,5,12,0.74)" },
  cardWrap: { width: "100%", maxWidth: 420, alignItems: "center" },
  card: {
    width: "100%",
    borderRadius: 26,
    padding: 22,
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.14)",
    overflow: "hidden",
    gap: 10
  },
  glow: { position: "absolute", top: -80, right: -60, width: 220, height: 220, borderRadius: 110, backgroundColor: "rgba(124,58,237,0.22)" },
  headerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  iconWrap: {
    width: 46,
    height: 46,
    borderRadius: 16,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(6,182,212,0.12)",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.12)"
  },
  closeButton: {
    width: 34,
    height: 34,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(255,255,255,0.08)"
  },
  title: { color: "#FFFFFF", fontSize: 21, lineHeight: 26, fontWeight: "800", letterSpacing: -0.5, marginTop: 4 },
  copy: { color: "rgba(255,255,255,0.72)", fontSize: 12, lineHeight: 18 },
  fieldWrap: { gap: 6, marginTop: 4 },
  fieldLabel: { color: "rgba(255,255,255,0.78)", fontSize: 10, fontWeight: "800", letterSpacing: 0.7, textTransform: "uppercase" },
  input: {
    height: 50,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.2)",
    backgroundColor: "rgba(255,255,255,0.07)",
    paddingHorizontal: 15,
    color: "#FFFFFF",
    fontSize: 20,
    fontWeight: "700",
    letterSpacing: 1.5,
    outlineWidth: 0
  },
  errorRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  errorText: { flex: 1, color: "#FDA4AF", fontSize: 10.5, lineHeight: 15, fontWeight: "600" },
  privacyNote: { color: "rgba(255,255,255,0.56)", fontSize: 10, lineHeight: 15, marginTop: 2 },
  submitButton: { marginTop: 8, width: "100%", minHeight: 46 },
  laterButton: { alignSelf: "center", paddingVertical: 6, paddingHorizontal: 10, marginTop: 2 },
  laterText: { color: "rgba(255,255,255,0.58)", fontSize: 10, fontWeight: "700" }
});
