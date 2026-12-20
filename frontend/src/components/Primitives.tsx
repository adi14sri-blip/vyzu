import { memo, useState } from "react";
import {
  ActivityIndicator,
  Image,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type StyleProp,
  type ImageSourcePropType,
  type PressableProps,
  type TextInputProps,
  type ViewStyle
} from "react-native";
import { LinearGradient } from "expo-linear-gradient";
import { BlurView } from "expo-blur";
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { MotionSystem } from "../motion/MotionSystem";
import { colors, radius, spacing } from "../theme/tokens";

export const logoImage = require("../../assets/vyzu-logo.png") as ImageSourcePropType;

export function Logo({ size = 44 }: { size?: number }) {
  return <Image source={logoImage} resizeMode="contain" style={{ width: size, height: size, borderRadius: size * 0.24 }} />;
}

export function BrandHeader({ subtitle }: { subtitle?: string }) {
  return (
    <View style={styles.brand}>
      <Logo size={42} />
      <View>
        <Text style={styles.brandName}>vyzu</Text>
        {subtitle ? <Text style={styles.brandSubtitle}>{subtitle}</Text> : null}
      </View>
    </View>
  );
}

export function AppButton({
  title,
  onPress,
  variant = "primary",
  disabled = false,
  loading = false,
  icon,
  style,
  ...props
}: PressableProps & {
  title: string;
  variant?: "primary" | "secondary" | "ghost" | "outline";
  loading?: boolean;
  icon?: React.ReactNode;
  style?: ViewStyle;
}) {
  const scale = useSharedValue(1);
  const animatedStyle = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }), [scale]);
  const background = variant === "primary" ? [colors.violet, "#6435D4"] : [colors.surfaceElevated, colors.surface];
  return (
    <Animated.View style={[animatedStyle, style]}>
      <Pressable
        accessibilityRole="button"
        disabled={disabled || loading}
        onPressIn={() => { scale.value = withSpring(0.97, MotionSystem.spring.gentle); }}
        onPressOut={() => { scale.value = withSpring(1, MotionSystem.spring.gentle); }}
        onPress={onPress}
        style={({ pressed }) => [
          styles.button,
          variant === "primary" ? undefined : styles.secondaryButton,
          variant === "outline" ? styles.outlineButton : undefined,
          variant === "ghost" ? styles.ghostButton : undefined,
          (disabled || loading) && styles.disabledButton,
          pressed && styles.pressedButton
        ]}
        {...props}
      >
        {variant === "primary" ? (
          <LinearGradient colors={background as [string, string]} style={StyleSheet.absoluteFill} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} />
        ) : null}
        {loading ? <ActivityIndicator color={colors.text} /> : icon}
        <Text style={styles.buttonText}>{title}</Text>
      </Pressable>
    </Animated.View>
  );
}

export function GlassCard({ children, style }: React.PropsWithChildren<{ style?: StyleProp<ViewStyle> }>) {
  return <GlassSurface intensity={30} style={StyleSheet.flatten([styles.glassCard, style])}>{children}</GlassSurface>;
}

/**
 * Decorative glass layers are kept in a memoized child so typing into a form
 * never recreates the gradient (or a native BlurView) on every keystroke.
 */
const GlassLayers = memo(function GlassLayers({ intensity }: { intensity: number }) {
  return (
    <>
      {/* Backdrop-filter blur is very expensive inside Safari scrolling lists.
          Web keeps the same layered gradient/glass look without live blur. */}
      {Platform.OS === "web" ? null : (
        <BlurView
          intensity={intensity}
          tint="dark"
          blurMethod="dimezisBlurViewSdk31Plus"
          pointerEvents="none"
          style={StyleSheet.absoluteFill}
        />
      )}
      <LinearGradient
        colors={["rgba(124,58,237,0.12)", "rgba(255,255,255,0.035)", "rgba(6,182,212,0.08)"]}
        start={{ x: 0, y: 0 }}
        end={{ x: 1, y: 1 }}
        pointerEvents="none"
        style={StyleSheet.absoluteFill}
      />
      <View pointerEvents="none" style={styles.glassHighlight} />
    </>
  );
});

export function GlassSurface({
  children,
  style,
  intensity = 24
}: React.PropsWithChildren<{ style?: StyleProp<ViewStyle>; intensity?: number }>) {
  return (
    <View style={[styles.glassSurface, style]}>
      <GlassLayers intensity={intensity} />
      {children}
    </View>
  );
}

export function SectionHeading({
  title,
  action,
  onAction
}: {
  title: string;
  action?: string;
  onAction?: () => void;
}) {
  return (
    <View style={styles.sectionHeading}>
      <Text style={styles.sectionTitle}>{title}</Text>
      {action ? (
        <Pressable onPress={onAction} hitSlop={8}>
          <Text style={styles.sectionAction}>{action}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/**
 * Memoized so a keystroke in one field does not re-render sibling fields.
 * Keep icons/callbacks stable in callers to get the full benefit.
 */
export const Field = memo(function Field({
  label,
  icon,
  secureTextEntry,
  ...props
}: TextInputProps & { label: string; icon: React.ReactNode }) {
  const [focused, setFocused] = useState(false);
  return (
    <View style={[styles.field, focused && styles.fieldFocused, focused && webFieldFocused]}>
      <View pointerEvents="none" style={styles.fieldIcon}>{icon}</View>
      <View style={styles.fieldBody}>
        <Text pointerEvents="none" style={[styles.fieldLabel, (focused || Boolean(props.value)) && styles.fieldLabelActive]}>{label}</Text>
        <TextInput
          placeholderTextColor={colors.textQuiet}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          selectionColor={colors.violetLight}
          onFocus={(event) => {
            setFocused(true);
            props.onFocus?.(event);
          }}
          onBlur={(event) => {
            setFocused(false);
            props.onBlur?.(event);
          }}
          secureTextEntry={secureTextEntry}
          style={[styles.fieldInput, webInputStyle]}
          {...props}
        />
      </View>
    </View>
  );
});

export function Pill({
  label,
  active = false,
  onPress,
  tone
}: {
  label: string;
  active?: boolean;
  onPress?: () => void;
  tone?: "violet" | "cyan" | "green";
}) {
  const tint = tone === "cyan" ? colors.cyan : tone === "green" ? colors.green : colors.violetLight;
  const tintBg = tone === "cyan" ? "rgba(6,182,212,0.13)" : tone === "green" ? "rgba(52,211,153,0.13)" : "rgba(167,139,250,0.13)";
  const tintBorder = tone === "cyan" ? "rgba(6,182,212,0.34)" : tone === "green" ? "rgba(52,211,153,0.34)" : "rgba(167,139,250,0.34)";
  return (
    <Pressable onPress={onPress} style={[styles.pill, active && { backgroundColor: tintBg, borderColor: tintBorder }]}>
      <Text style={[styles.pillText, active && { color: tint }]}>{label}</Text>
    </Pressable>
  );
}

export function Avatar({
  initials,
  colors: gradientColors,
  size = 44,
  image
}: {
  initials: string;
  colors: readonly [string, string] | [string, string];
  size?: number;
  image?: ImageSourcePropType;
}) {
  return (
    <LinearGradient
      colors={gradientColors}
      style={{ width: size, height: size, borderRadius: size / 2, alignItems: "center", justifyContent: "center" }}
      start={{ x: 0.1, y: 1 }}
      end={{ x: 0.9, y: 0 }}
    >
      {image ? (
        <Image source={image} style={{ width: size - 4, height: size - 4, borderRadius: (size - 4) / 2 }} />
      ) : (
        <Text style={{ color: "#FFFFFF", fontSize: size * 0.29, fontWeight: "800" }}>{initials}</Text>
      )}
    </LinearGradient>
  );
}

export function Surface({ children, style }: React.PropsWithChildren<{ style?: ViewStyle }>) {
  return <View style={[styles.surface, style]}>{children}</View>;
}

const webInputStyle = Platform.OS === "web"
  ? ({
      // The container border is the focus ring; suppress Safari's default
      // outline so focus does not draw a second, jumpy ring around the input.
      outlineStyle: "none",
      outlineWidth: 0,
      caretColor: colors.violetLight
    } as unknown as ViewStyle)
  : null;

const webFieldFocused = Platform.OS === "web"
  ? ({
      // Outline paints outside the box and never affects layout.
      outline: "2px solid rgba(167,139,250,0.32)",
      outlineOffset: "1px"
    } as unknown as ViewStyle)
  : null;

const styles = StyleSheet.create({
  brand: { flexDirection: "row", alignItems: "center", gap: 10 },
  brandName: { color: colors.text, fontSize: 24, fontWeight: "800", letterSpacing: -1.2 },
  brandSubtitle: { color: colors.textMuted, fontSize: 11, marginTop: -2 },
  button: {
    minHeight: 50,
    overflow: "hidden",
    borderRadius: radius.md,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 9,
    paddingHorizontal: spacing.lg,
    backgroundColor: colors.violet
  },
  secondaryButton: { backgroundColor: colors.surfaceElevated, borderWidth: 1, borderColor: colors.border },
  outlineButton: { backgroundColor: "transparent", borderColor: colors.borderStrong },
  ghostButton: { backgroundColor: "transparent", borderWidth: 0 },
  disabledButton: { opacity: 0.56 },
  pressedButton: { opacity: 0.9 },
  buttonText: { color: colors.text, fontWeight: "700", fontSize: 14, letterSpacing: 0.1 },
  glassCard: {
    borderRadius: radius.lg,
    padding: spacing.lg
  },
  glassSurface: {
    overflow: "hidden",
    backgroundColor: colors.surfaceGlass,
    borderColor: "rgba(255,255,255,0.15)",
    borderWidth: 1
  },
  glassHighlight: { position: "absolute", top: 0, left: 12, right: 12, height: 1, backgroundColor: "rgba(255,255,255,0.3)" },
  sectionHeading: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: spacing.md },
  sectionTitle: { color: colors.text, fontSize: 18, fontWeight: "700", letterSpacing: -0.3 },
  sectionAction: { color: colors.violetLight, fontSize: 13, fontWeight: "600" },
  field: {
    minHeight: 60,
    borderRadius: radius.md,
    borderColor: colors.border,
    borderWidth: 1,
    backgroundColor: "rgba(9,9,11,0.56)",
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 14,
    gap: 12
  },
  fieldFocused: { borderColor: "rgba(124,58,237,0.72)", backgroundColor: "rgba(124,58,237,0.06)" },
  fieldIcon: { width: 20, alignItems: "center" },
  fieldBody: { flex: 1, justifyContent: "center", minHeight: 57 },
  fieldLabel: { color: colors.textMuted, fontSize: 14, position: "absolute", top: 21, left: 0 },
  fieldLabelActive: { top: 6, fontSize: 10, color: colors.violetLight },
  fieldInput: { color: colors.text, fontSize: 14, paddingVertical: 0, paddingTop: 16, minHeight: 38 },
  pill: { borderRadius: radius.pill, borderWidth: 1, borderColor: colors.border, paddingVertical: 8, paddingHorizontal: 13, backgroundColor: "rgba(255,255,255,0.025)" },
  pillText: { color: colors.textMuted, fontSize: 12, fontWeight: "600" },
  surface: { borderRadius: radius.md, backgroundColor: colors.surface, borderColor: colors.border, borderWidth: 1 }
});
