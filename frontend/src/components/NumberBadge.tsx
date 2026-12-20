import { Ionicons } from "@expo/vector-icons";
import { StyleSheet, Text, View } from "react-native";
import type { UserProfile } from "../services/api";
import { colors } from "../theme/tokens";

type NumberFields = Pick<UserProfile, "permanentNumber" | "searchNumber" | "numberStatus" | "searchNumberExpiresAt">;

/**
 * Subtle PN-xx / SN-xxx badge. Pending Search Numbers show a temporary amber
 * pill with the hours left before promotion; Permanent Numbers show a verified
 * green pill. Labels never include secrets — only the public number itself.
 */
export function NumberBadge({
  user,
  size = "md",
  showNote = false
}: {
  user: NumberFields | null | undefined;
  size?: "sm" | "md";
  showNote?: boolean;
}) {
  if (!user) return null;
  const permanentNumber =
    typeof user.permanentNumber === "number" && Number.isInteger(user.permanentNumber) && user.permanentNumber > 0
      ? user.permanentNumber
      : null;
  const searchNumber =
    typeof user.searchNumber === "string" && /^\d{3,4}$/.test(user.searchNumber) ? user.searchNumber : null;
  if (permanentNumber === null && !searchNumber) return null;

  const isPermanent = user.numberStatus === "PERMANENT_PN" || (permanentNumber !== null && !searchNumber);
  const label = isPermanent && permanentNumber !== null ? `PN-${permanentNumber}` : `SN-${searchNumber}`;

  const expiresAt = user.searchNumberExpiresAt ? Date.parse(user.searchNumberExpiresAt) : NaN;
  const hoursLeft = Number.isFinite(expiresAt) ? Math.max(0, Math.ceil((expiresAt - Date.now()) / 3_600_000)) : null;
  const note = isPermanent
    ? "Permanent Vyzu number · verified"
    : `Temporary Search Number · promotes to Permanent PN${hoursLeft === null ? "" : ` in ${hoursLeft}h`}`;

  const small = size === "sm";
  const tone = isPermanent ? colors.green : colors.amber;

  return (
    <View style={styles.wrap}>
      <View
        accessibilityRole="text"
        accessibilityLabel={isPermanent ? `Permanent number ${label}, verified` : `Temporary Search Number ${label}. ${note}`}
        style={[styles.badge, small && styles.badgeSmall, isPermanent ? styles.badgePermanent : styles.badgePending]}
      >
        <Ionicons name={isPermanent ? "shield-checkmark" : "time-outline"} size={small ? 9 : 11} color={tone} />
        <Text style={[styles.label, small && styles.labelSmall, { color: tone }]}>{label}</Text>
      </View>
      {showNote ? <Text style={styles.note}>{note}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { alignSelf: "flex-start", gap: 4 },
  badge: { flexDirection: "row", alignItems: "center", gap: 4, borderRadius: 99, paddingHorizontal: 7, paddingVertical: 3, borderWidth: 1 },
  badgeSmall: { paddingHorizontal: 6, paddingVertical: 2 },
  badgePermanent: { backgroundColor: "rgba(52,211,153,0.12)", borderColor: "rgba(52,211,153,0.28)" },
  badgePending: { backgroundColor: "rgba(251,191,36,0.12)", borderColor: "rgba(251,191,36,0.28)" },
  label: { fontSize: 9, fontWeight: "800", letterSpacing: 0.4 },
  labelSmall: { fontSize: 8, letterSpacing: 0.3 },
  note: { color: colors.textQuiet, fontSize: 8, lineHeight: 12 }
});
