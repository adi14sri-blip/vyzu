import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { LinearGradient } from "expo-linear-gradient";
import * as Haptics from "expo-haptics";
import Animated, {
  FadeIn,
  FadeInDown,
  FadeInUp,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withSpring,
  withTiming
} from "react-native-reanimated";
import { AmbientBackground } from "../components/AmbientBackground";
import { AppButton, BrandHeader, Field, GlassCard, Logo } from "../components/Primitives";
import { MotionSystem } from "../motion/MotionSystem";
import { fetchMe, requestPnOtp, signIn, signInWithSupabaseSession, signUp, storeTokens, verifyPnOtp } from "../services/api";
import {
  PN_OTP_GENERIC_MESSAGE,
  PN_OTP_RESEND_SECONDS,
  getPasswordAuthErrorMessage,
  getPnAuthErrorMessage,
  isValidPnOtpInput,
  normalizeAuthEmail,
  normalizeAuthUsername,
  normalizePermanentNumberInput,
  sanitizePnOtpInput,
  validateSigninInput,
  validateSignupInput
} from "../services/auth-flow";
import {
  getSupabaseAuthMessage,
  readSupabaseCallback,
  sendSupabaseEmailOtp,
  verifySupabaseEmailOtp
} from "../services/supabase-auth";
import { colors, radius, spacing } from "../theme/tokens";
import { webShellStyle, webVerticalScrollStyle } from "../theme/web-scroll";

type AuthMode = "signin" | "signup";

// Stable icon elements keep memoized Field siblings from re-rendering on every
// keystroke in another input.
const NAME_ICON = <Ionicons name="person-outline" size={17} color={colors.textMuted} />;
const USERNAME_ICON = <Text style={{ color: colors.textMuted, fontWeight: "700" }}>@</Text>;
const EMAIL_ICON = <Ionicons name="mail-outline" size={17} color={colors.textMuted} />;
const PASSWORD_ICON = <Ionicons name="lock-closed-outline" size={17} color={colors.textMuted} />;
const OTP_ICON = <Ionicons name="keypad-outline" size={17} color={colors.textMuted} />;
const PN_ICON = <Ionicons name="keypad-outline" size={17} color={colors.amber} />;

export function SplashScreen() {
  const logoScale = useSharedValue(0.6);
  const logoOpacity = useSharedValue(0);
  const orbitRotation = useSharedValue(0);
  const pulseScale = useSharedValue(0.95);
  const logoStyle = useAnimatedStyle(() => ({
    opacity: logoOpacity.value,
    transform: [{ scale: logoScale.value }]
  }), [logoOpacity, logoScale]);
  const orbitStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${orbitRotation.value}deg` }]
  }), [orbitRotation]);
  const pulseStyle = useAnimatedStyle(() => ({
    transform: [{ scale: pulseScale.value }]
  }), [pulseScale]);

  useEffect(() => {
    logoScale.value = withSpring(1, MotionSystem.spring.bouncy);
    logoOpacity.value = withTiming(1, { duration: 420 });
    orbitRotation.value = withRepeat(withTiming(360, { duration: 6800 }), -1, false);
    pulseScale.value = withRepeat(
      withSequence(
        withTiming(1.1, { duration: 1150 }),
        withTiming(0.95, { duration: 1150 })
      ),
      -1,
      false
    );
  }, [logoOpacity, logoScale, orbitRotation, pulseScale]);

  return (
    <View style={styles.splash}>
      <LinearGradient colors={["rgba(124,58,237,0.12)", "transparent", "rgba(6,182,212,0.08)"]} style={StyleSheet.absoluteFill} />
      <View style={[styles.splashOrb, styles.splashOrbViolet]} />
      <View style={[styles.splashOrb, styles.splashOrbCyan]} />
      <Animated.View style={[styles.splashLogoWrap, logoStyle]}>
        <Animated.View style={[styles.splashGlow, pulseStyle]} />
        <Animated.View style={[styles.splashRingOuter, pulseStyle]} />
        <Animated.View style={[styles.splashOrbit, orbitStyle]}><View style={styles.splashOrbitDot} /></Animated.View>
        <Logo size={114} />
      </Animated.View>
      <Animated.View entering={FadeInUp.delay(500).duration(420).easing(MotionSystem.timing.entrance.easing)} style={styles.splashWordmark}>
        <Text style={styles.splashName}>Vyzu</Text>
        <Text style={styles.splashTagline}>Your world. In motion.</Text>
      </Animated.View>
      <View style={styles.splashFooter}><View style={styles.splashDot} /><Text style={styles.splashFooterText}>A little more you, every day</Text></View>
    </View>
  );
}

function showProviderUnavailable(provider: string) {
  const message = provider === "Phone OTP"
    ? "Phone OTP is not connected yet. Expo Go needs a reCAPTCHA verifier, and real SMS may incur charges."
    : "This provider needs additional setup before it can securely sign you in.";
  Alert.alert(`${provider} sign-in`, message);
}

const AuthCardBrand = memo(function AuthCardBrand({ mode, isCompact }: { mode: AuthMode; isCompact: boolean }) {
  return (
    <View style={styles.authCardBrand}>
      {isCompact ? <Logo size={58} /> : null}
      {isCompact ? <Text style={styles.cardBrandName}>Vyzu</Text> : <Text style={styles.cardEyebrow}>YOU BELONG HERE</Text>}
      <Text style={styles.cardHeadline}>{mode === "signin" ? "Welcome back" : "Find your people"}</Text>
      <Text style={styles.cardSubhead}>{mode === "signin" ? "Pick up right where you left off." : "A new page starts with a hello."}</Text>
    </View>
  );
});

const AuthModeSwitch = memo(function AuthModeSwitch({
  mode,
  onSignin,
  onSignup
}: {
  mode: AuthMode;
  onSignin: () => void;
  onSignup: () => void;
}) {
  return (
    <View style={styles.authModeSwitch}>
      <Pressable onPress={onSignin} style={[styles.modeButton, mode === "signin" && styles.modeButtonActive]}><Text style={[styles.modeText, mode === "signin" && styles.modeTextActive]}>Sign in</Text></Pressable>
      <Pressable onPress={onSignup} style={[styles.modeButton, mode === "signup" && styles.modeButtonActive]}><Text style={[styles.modeText, mode === "signup" && styles.modeTextActive]}>Create account</Text></Pressable>
    </View>
  );
});

const AuthAlternativeSignins = memo(function AuthAlternativeSignins({
  isTiny,
  onStartOtp,
  onStartPn
}: {
  isTiny: boolean;
  onStartOtp: () => void;
  onStartPn: () => void;
}) {
  return (
    <>
      <View style={styles.orRow}><View style={styles.orRule} /><Text style={styles.orText}>OR CONTINUE WITH</Text><View style={styles.orRule} /></View>
      <View style={[styles.providerRow, isTiny && styles.providerRowTiny]}>
        <AppButton title="Google" variant="outline" onPress={() => showProviderUnavailable("Google")} icon={<Text style={styles.googleG}>G</Text>} style={isTiny ? styles.providerButtonTiny : { flex: 1 }} />
        <AppButton title="Apple" variant="outline" onPress={() => showProviderUnavailable("Apple")} icon={<Ionicons name="logo-apple" size={17} color={colors.text} />} style={isTiny ? styles.providerButtonTiny : { flex: 1 }} />
      </View>
      <AppButton
        title="Continue with email code"
        variant="outline"
        onPress={onStartOtp}
        icon={<Ionicons name="mail-unread-outline" size={17} color={colors.violetLight} />}
        style={styles.emailOtpButton}
      />
      <Text style={styles.emailOtpHint}>We’ll email a 6-digit code and a magic link. No password needed.</Text>
      <AppButton
        title="Sign in with PN"
        variant="outline"
        onPress={onStartPn}
        icon={<Ionicons name="keypad-outline" size={17} color={colors.amber} />}
        style={styles.pnStartButton}
      />
      <Text style={styles.emailOtpHint}>Your Permanent Number identifies the account. A code to its verified email still signs you in.</Text>
      <Pressable onPress={() => showProviderUnavailable("Phone OTP")} style={styles.phoneButton}>
        <Ionicons name="phone-portrait-outline" size={15} color={colors.violetLight} />
        <Text style={styles.phoneButtonText}>Continue with phone</Text>
        <Ionicons name="chevron-forward" size={14} color={colors.textQuiet} />
      </Pressable>
    </>
  );
});

const AuthCardPanel = memo(function AuthCardPanel({
  isCompact,
  isTiny,
  onPreview,
  onAuthenticated
}: {
  isCompact: boolean;
  isTiny: boolean;
  onPreview: () => void;
  onAuthenticated: (result: Awaited<ReturnType<typeof signIn>>) => void | Promise<void>;
}) {
  const [mode, setMode] = useState<AuthMode>("signin");
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [otpStage, setOtpStage] = useState<"off" | "email" | "code">("off");
  const [otpCode, setOtpCode] = useState("");
  const [otpBusy, setOtpBusy] = useState(false);
  const [otpCooldown, setOtpCooldown] = useState(0);
  const [otpNotice, setOtpNotice] = useState("");
  const [pnStage, setPnStage] = useState<"off" | "pn" | "code">("off");
  const [pnInput, setPnInput] = useState("");
  const [pnCode, setPnCode] = useState("");
  const [pnBusy, setPnBusy] = useState(false);
  const [pnCooldown, setPnCooldown] = useState(0);
  const [pnNotice, setPnNotice] = useState("");
  const callbackHandled = useRef(false);
  const updateOtpCode = useCallback((value: string) => {
    setOtpCode(value.replace(/\D/g, "").slice(0, 6));
  }, []);
  // Paste-friendly: keeps digits only and accepts the 6–8 digit Supabase codes.
  const updatePnCode = useCallback((value: string) => {
    setPnCode(sanitizePnOtpInput(value));
  }, []);
  const selectSignin = useCallback(() => setMode("signin"), []);
  const selectSignup = useCallback(() => setMode("signup"), []);
  const toggleShowPassword = useCallback(() => setShowPassword((value) => !value), []);
  const strength = useMemo(() => {
    const checks = [password.length >= 10, /[a-z]/.test(password) && /[A-Z]/.test(password), /\d/.test(password), /[^A-Za-z0-9]/.test(password)];
    return checks.filter(Boolean).length;
  }, [password]);

  useEffect(() => {
    setError("");
    setOtpStage("off");
    setOtpCode("");
    setOtpNotice("");
    setOtpCooldown(0);
    setPnStage("off");
    setPnInput("");
    setPnCode("");
    setPnNotice("");
    setPnCooldown(0);
  }, [mode]);

  useEffect(() => {
    if (otpCooldown <= 0) return;
    const timer = setTimeout(() => setOtpCooldown((seconds) => Math.max(0, seconds - 1)), 1000);
    return () => clearTimeout(timer);
  }, [otpCooldown]);

  useEffect(() => {
    if (pnCooldown <= 0) return;
    const timer = setTimeout(() => setPnCooldown((seconds) => Math.max(0, seconds - 1)), 1000);
    return () => clearTimeout(timer);
  }, [pnCooldown]);

  const exchangeSupabaseToken = async (accessToken: string, hints?: { name?: string; username?: string }) => {
    const session = await signInWithSupabaseSession({
      accessToken,
      name: hints?.name?.trim() || undefined,
      username: hints?.username?.trim() || undefined
    });
    await storeTokens(session);
    const refreshed = await fetchMe().catch(() => null);
    const result = refreshed ? { ...session, user: refreshed.user } : session;
    if (Platform.OS !== "web") await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    await onAuthenticated(result);
  };

  // Magic-link returns land on the root URL with the session in the hash (or
  // query). Consume and scrub it immediately, then exchange it for a Vyzu session.
  useEffect(() => {
    if (callbackHandled.current) return;
    callbackHandled.current = true;
    const callback = readSupabaseCallback();
    if (callback.error) {
      setError(callback.error === "access_denied" ? "That sign-in link was cancelled. Request a new one." : callback.error);
      return;
    }
    const token = callback.accessToken;
    if (!token) return;
    setOtpStage("off");
    setOtpBusy(true);
    setError("");
    void (async () => {
      try {
        await exchangeSupabaseToken(token);
      } catch (reason) {
        setError(getSupabaseAuthMessage(reason));
        if (Platform.OS !== "web") await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      } finally {
        setOtpBusy(false);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const sendOtp = async () => {
    setError("");
    setOtpNotice("");
    const cleanEmail = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setError("Enter a valid email address.");
      return;
    }
    setOtpBusy(true);
    try {
      await sendSupabaseEmailOtp({ email: cleanEmail, createUser: true });
      setEmail(cleanEmail);
      setOtpStage("code");
      setOtpCooldown(60);
      setOtpNotice("Check your inbox for a 6-digit code. The same email also contains a magic link you can tap instead.");
    } catch (reason) {
      setError(getSupabaseAuthMessage(reason));
    } finally {
      setOtpBusy(false);
    }
  };

  const verifyOtp = async () => {
    setError("");
    if (!/^\d{6}$/.test(otpCode)) {
      setError("Enter the 6-digit code from your email.");
      return;
    }
    setOtpBusy(true);
    try {
      const session = await verifySupabaseEmailOtp({ email, code: otpCode });
      await exchangeSupabaseToken(session.accessToken, { name: displayName, username });
    } catch (reason) {
      setError(getSupabaseAuthMessage(reason));
      if (Platform.OS !== "web") await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } finally {
      setOtpBusy(false);
    }
  };

  const exitOtp = () => {
    setOtpStage("off");
    setOtpCode("");
    setOtpNotice("");
    setError("");
    setOtpCooldown(0);
  };

  const submit = async () => {
    setError("");
    const emailError = mode === "signup"
      ? validateSignupInput({ username, displayName, email, password })
      : validateSigninInput({ email, password });
    if (emailError) {
      setError(emailError);
      return;
    }
    const cleanEmail = normalizeAuthEmail(email);
    const cleanUsername = normalizeAuthUsername(username);
    const cleanDisplayName = displayName.trim();
    setBusy(true);
    try {
      // Password auth is owned by the Vyzu backend. Calling it directly keeps
      // backend-only accounts, email-code accounts and legacy Firebase-linked
      // accounts from getting stuck behind a second password/verification store.
      const result = mode === "signup"
        ? await signUp({ username: cleanUsername, displayName: cleanDisplayName, email: cleanEmail, password })
        : await signIn(cleanEmail, password);
      if (Platform.OS !== "web") await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await onAuthenticated(result);
    } catch (reason) {
      setError(getPasswordAuthErrorMessage(reason, mode));
      if (Platform.OS !== "web") await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } finally {
      setBusy(false);
    }
  };

  const startOtp = useCallback(() => {
    setOtpStage("email");
    setPnStage("off");
    setError("");
    setOtpNotice("");
    setPnNotice("");
  }, []);

  const startPn = useCallback(() => {
    setPnStage("pn");
    setOtpStage("off");
    setError("");
    setOtpNotice("");
    setPnNotice("");
    setPnCode("");
  }, []);

  const exitPn = () => {
    setPnStage("off");
    setPnInput("");
    setPnCode("");
    setPnNotice("");
    setPnCooldown(0);
    setError("");
  };

  const requestPnCode = async () => {
    setError("");
    setPnNotice("");
    const normalized = normalizePermanentNumberInput(pnInput);
    if (!normalized) {
      setError("Enter a valid Permanent Number, for example PN-23.");
      return;
    }
    setPnBusy(true);
    try {
      const result = await requestPnOtp(normalized);
      // The API intentionally returns the same generic message for every PN.
      setPnInput(normalized);
      setPnStage("code");
      setPnCooldown(PN_OTP_RESEND_SECONDS);
      setPnNotice(result.message || PN_OTP_GENERIC_MESSAGE);
      setPnCode("");
    } catch (reason) {
      setError(getPnAuthErrorMessage(reason, "request"));
      if (Platform.OS !== "web") await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } finally {
      setPnBusy(false);
    }
  };

  const submitPnCode = async () => {
    setError("");
    const normalized = normalizePermanentNumberInput(pnInput);
    if (!normalized) {
      setError("Enter a valid Permanent Number, for example PN-23.");
      return;
    }
    if (!isValidPnOtpInput(pnCode)) {
      setError("Enter the 6–8 digit code from your email.");
      return;
    }
    setPnBusy(true);
    try {
      const session = await verifyPnOtp({ pn: normalized, token: pnCode });
      await storeTokens(session);
      const refreshed = await fetchMe().catch(() => null);
      const result = refreshed ? { ...session, user: refreshed.user } : session;
      if (Platform.OS !== "web") await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await onAuthenticated(result);
    } catch (reason) {
      setError(getPnAuthErrorMessage(reason, "verify"));
      if (Platform.OS !== "web") await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } finally {
      setPnBusy(false);
    }
  };

  return (
    <Animated.View entering={FadeInUp.duration(400)} style={[styles.authCardWrap, !isCompact && styles.authCardWrapWide]}>
              <GlassCard style={StyleSheet.flatten([styles.authCard, isTiny && styles.authCardTiny])}>
                <AuthCardBrand mode={mode} isCompact={isCompact} />
                <AuthModeSwitch mode={mode} onSignin={selectSignin} onSignup={selectSignup} />
                <Animated.View key={`${mode}-${otpStage}-${pnStage}`} entering={FadeIn.duration(160)} style={styles.fields}>
                  {pnStage === "pn" ? (
                    <>
                      <Field
                        label="Permanent Number"
                        icon={PN_ICON}
                        value={pnInput}
                        onChangeText={setPnInput}
                        placeholder="PN-23"
                        keyboardType="number-pad"
                        inputMode="numeric"
                        maxLength={13}
                        autoCapitalize="characters"
                        autoCorrect={false}
                        textContentType="username"
                        autoComplete="off"
                      />
                      <Text style={styles.otpHint}>Type PN-23 or just 23. Your Permanent Number is public, so it never signs you in alone — we’ll email a one-time code to the address on the account.</Text>
                    </>
                  ) : pnStage === "code" ? (
                    <>
                      <View style={styles.pnSentRow}>
                        <View style={styles.otpSentIcon}><Ionicons name="keypad-outline" size={17} color={colors.amber} /></View>
                        <View style={styles.otpSentCopy}>
                          <Text style={styles.otpSentLabel}>Permanent Number</Text>
                          <Text style={styles.pnSentValue}>{pnInput}</Text>
                        </View>
                      </View>
                      <Field
                        label="Verification code"
                        icon={OTP_ICON}
                        value={pnCode}
                        onChangeText={updatePnCode}
                        placeholder="6–8 digits"
                        keyboardType="number-pad"
                        inputMode="numeric"
                        maxLength={8}
                        textContentType="oneTimeCode"
                        autoComplete="one-time-code"
                        autoCorrect={false}
                      />
                      <Text style={styles.otpHint}>Paste the 6–8 digit code from the email. It expires shortly and can only be used for this Permanent Number.</Text>
                    </>
                  ) : (
                  <>
                  {mode === "signup" ? (
                    <>
                      <View style={[styles.nameRow, isCompact && styles.nameRowCompact]}>
                        <View style={styles.nameField}>
                          <Field label="Your name" icon={NAME_ICON} value={displayName} onChangeText={setDisplayName} textContentType="name" autoComplete="name" autoCapitalize="words" />
                        </View>
                        <View style={styles.nameField}>
                          <Field label="@username" icon={USERNAME_ICON} value={username} onChangeText={setUsername} autoCapitalize="none" autoCorrect={false} autoComplete="username" textContentType="username" />
                        </View>
                      </View>
                      <Text style={styles.privacyHint}>Your @username is your public identity everywhere. Phone number stays private unless you choose to share it.</Text>
                    </>
                  ) : null}
                  {otpStage === "code" ? (
                    <>
                      <View style={styles.otpSentRow}>
                        <View style={styles.otpSentIcon}><Ionicons name="mail-unread-outline" size={17} color={colors.violetLight} /></View>
                        <View style={styles.otpSentCopy}>
                          <Text style={styles.otpSentLabel}>Code sent to</Text>
                          <Text style={styles.otpSentEmail}>{email}</Text>
                        </View>
                      </View>
                      <Field
                        label="6-digit code"
                        icon={OTP_ICON}
                        value={otpCode}
                        onChangeText={updateOtpCode}
                        keyboardType="number-pad"
                        inputMode="numeric"
                        maxLength={6}
                        textContentType="oneTimeCode"
                        autoComplete="one-time-code"
                        autoCorrect={false}
                      />
                      <Text style={styles.otpHint}>Paste the 6-digit code from the email — or tap the magic link in the same email to sign in automatically.</Text>
                    </>
                  ) : (
                    <Field label="Email address" icon={EMAIL_ICON} value={email} onChangeText={setEmail} keyboardType="email-address" textContentType="emailAddress" autoComplete="email" autoCorrect={false} />
                  )}
                  {otpStage === "off" ? (
                    <>
                      <View>
                        <Field label="Password" icon={PASSWORD_ICON} value={password} onChangeText={setPassword} secureTextEntry={!showPassword} textContentType={mode === "signup" ? "newPassword" : "password"} autoComplete={mode === "signup" ? "new-password" : "current-password"} />
                        <Pressable onPress={toggleShowPassword} hitSlop={12} style={styles.eyeToggle} accessibilityLabel={showPassword ? "Hide password" : "Show password"}>
                          <Ionicons name={showPassword ? "eye-off-outline" : "eye-outline"} size={18} color={colors.textMuted} />
                        </Pressable>
                      </View>
                      {mode === "signup" && password.length ? (
                        <View style={styles.strengthWrap}>
                          <View style={styles.strengthBars}>{[0, 1, 2, 3].map((step) => <View key={step} style={[styles.strengthBar, step < strength && { backgroundColor: strength < 2 ? colors.rose : strength < 4 ? colors.amber : colors.green }]} />)}</View>
                          <Text style={styles.strengthText}>{strength < 2 ? "A little more strength" : strength < 4 ? "Getting stronger" : "Strong password"}</Text>
                        </View>
                      ) : null}
                    </>
                  ) : null}
                  </>
                  )}
                </Animated.View>
                {otpStage === "off" && pnStage === "off" && mode === "signin" ? <Pressable onPress={() => Alert.alert("Sign in without your password", "Tap “Continue with email code” below. We’ll email a 6-digit code and a magic link that sign you in to your existing Vyzu account.")} style={styles.forgotButton}><Text style={styles.forgotText}>Forgot password?</Text></Pressable> : null}
                <View style={styles.messageSlot}>
                  {error ? (
                    <View accessibilityRole="alert" style={styles.errorBox}><Ionicons name="alert-circle-outline" size={17} color={colors.rose} /><Text style={styles.errorText}>{error}</Text></View>
                  ) : otpBusy && otpStage === "off" && pnStage === "off" ? (
                    <View style={styles.otpNoticeBox}><Ionicons name="sync-outline" size={16} color={colors.cyan} /><Text style={styles.otpNoticeText}>Signing you in from your email link…</Text></View>
                  ) : pnNotice && pnStage !== "off" ? (
                    <View style={styles.pnNoticeBox}><Ionicons name="shield-checkmark-outline" size={16} color={colors.amber} /><Text style={styles.otpNoticeText}>{pnNotice}</Text></View>
                  ) : otpNotice && otpStage !== "off" ? (
                    <View style={styles.otpNoticeBox}><Ionicons name="mail-outline" size={16} color={colors.cyan} /><Text style={styles.otpNoticeText}>{otpNotice}</Text></View>
                  ) : null}
                </View>
                {pnStage === "pn" ? (
                  <>
                    <AppButton
                      title="Send verification code"
                      onPress={() => void requestPnCode()}
                      loading={pnBusy}
                      disabled={!pnInput.trim()}
                      icon={<Ionicons name="paper-plane-outline" size={17} color="#FFFFFF" />}
                    />
                    <Text style={styles.otpHint}>If that Permanent Number is registered with a verified email, a one-time code is on its way. Nothing here reveals whether it exists.</Text>
                    <Pressable onPress={exitPn} style={styles.otpBackButton}>
                      <Ionicons name="arrow-back" size={14} color={colors.textMuted} />
                      <Text style={styles.otpBackText}>Use password instead</Text>
                    </Pressable>
                  </>
                ) : pnStage === "code" ? (
                  <>
                    <AppButton
                      title="Verify & sign in"
                      onPress={() => void submitPnCode()}
                      loading={pnBusy}
                      disabled={!isValidPnOtpInput(pnCode)}
                      icon={<Ionicons name="shield-checkmark-outline" size={17} color="#FFFFFF" />}
                    />
                    <View style={styles.resendRow}>
                      <Pressable disabled={pnCooldown > 0 || pnBusy} onPress={() => void requestPnCode()}>
                        <Text style={[styles.resendText, pnCooldown > 0 && styles.resendTextDisabled]}>
                          {pnCooldown > 0 ? `Resend code in ${pnCooldown}s` : "Resend code"}
                        </Text>
                      </Pressable>
                      <Pressable disabled={pnBusy} onPress={() => { setPnStage("pn"); setPnCode(""); setPnNotice(""); setError(""); }}>
                        <Text style={styles.resendText}>Change PN</Text>
                      </Pressable>
                    </View>
                    <Pressable onPress={exitPn} style={styles.otpBackButton}>
                      <Ionicons name="arrow-back" size={14} color={colors.textMuted} />
                      <Text style={styles.otpBackText}>Use password instead</Text>
                    </Pressable>
                  </>
                ) : otpStage === "off" ? (
                  <>
                    <AppButton title={mode === "signin" ? "Sign in" : "Create account"} onPress={submit} loading={busy} disabled={!email || !password || (mode === "signup" && (!username || !displayName))} icon={<Ionicons name="arrow-forward" size={17} color="#FFFFFF" />} />
                    <AuthAlternativeSignins isTiny={isTiny} onStartOtp={startOtp} onStartPn={startPn} />
                  </>
                ) : otpStage === "email" ? (
                  <>
                    <AppButton
                      title="Email me a 6-digit code"
                      onPress={() => void sendOtp()}
                      loading={otpBusy}
                      disabled={!email.trim()}
                      icon={<Ionicons name="paper-plane-outline" size={17} color="#FFFFFF" />}
                    />
                    <Text style={styles.otpHint}>We’ll email a 6-digit code and a magic link. Existing emails sign in to their Vyzu account; new emails create one automatically.</Text>
                    <Pressable onPress={exitOtp} style={styles.otpBackButton}>
                      <Ionicons name="arrow-back" size={14} color={colors.textMuted} />
                      <Text style={styles.otpBackText}>Use password instead</Text>
                    </Pressable>
                  </>
                ) : (
                  <>
                    <AppButton
                      title="Verify & continue"
                      onPress={() => void verifyOtp()}
                      loading={otpBusy}
                      disabled={otpCode.length !== 6}
                      icon={<Ionicons name="shield-checkmark-outline" size={17} color="#FFFFFF" />}
                    />
                    <View style={styles.resendRow}>
                      <Pressable disabled={otpCooldown > 0 || otpBusy} onPress={() => void sendOtp()}>
                        <Text style={[styles.resendText, otpCooldown > 0 && styles.resendTextDisabled]}>
                          {otpCooldown > 0 ? `Resend code in ${otpCooldown}s` : "Resend code"}
                        </Text>
                      </Pressable>
                      <Pressable disabled={otpBusy} onPress={() => { setOtpStage("email"); setOtpCode(""); setError(""); setOtpNotice(""); }}>
                        <Text style={styles.resendText}>Change email</Text>
                      </Pressable>
                    </View>
                    <Pressable onPress={exitOtp} style={styles.otpBackButton}>
                      <Ionicons name="arrow-back" size={14} color={colors.textMuted} />
                      <Text style={styles.otpBackText}>Use password instead</Text>
                    </Pressable>
                  </>
                )}
                <Text style={styles.legal}>By continuing, you agree to our <Text style={styles.legalLink}>Terms</Text> and <Text style={styles.legalLink}>Privacy Policy</Text>.</Text>
              </GlassCard>
              <AppButton title="Explore the preview" variant="ghost" onPress={onPreview} icon={<Ionicons name="sparkles-outline" size={17} color={colors.violetLight} />} style={styles.previewButton} />
              <Text style={styles.previewHint}>Look around the preview · no account needed</Text>
    </Animated.View>
  );
});

const AuthBackdrop = memo(function AuthBackdrop() {
  return (
    <>
      <LinearGradient colors={["#09090B", "#100D18", "#09090B"]} style={StyleSheet.absoluteFill} />
      <View pointerEvents="none" style={[styles.authGlow, styles.authGlowTop]} />
      <View pointerEvents="none" style={[styles.authGlow, styles.authGlowSide]} />
      <View pointerEvents="none" style={styles.floatingSparkOne} />
      <View pointerEvents="none" style={styles.floatingSparkTwo} />
    </>
  );
});

const AuthStory = memo(function AuthStory() {
  return (
    <Animated.View entering={FadeInDown.duration(500)} style={styles.authStory}>
      <BrandHeader subtitle="Social, with room for all of you." />
      <View style={styles.authHeroCopy}>
        <View style={styles.heroEyebrowRow}><View style={styles.liveDot} /><Text style={styles.heroEyebrow}>A new kind of social</Text></View>
        <Text style={styles.heroTitle}>Your people.{`\n`}Your <Text style={styles.heroAccent}>kind</Text> of loud.</Text>
        <Text style={styles.heroDescription}>Share the little things, find your next big thing, and feel a little closer to the people who make you, you.</Text>
      </View>
      <View style={styles.creatorFloatCard}>
        <LinearGradient colors={["rgba(124,58,237,0.2)", "rgba(6,182,212,0.12)"]} style={StyleSheet.absoluteFill} />
        <View style={styles.floatCardTop}>
          <View style={styles.floatAvatar}><Ionicons name="people-outline" size={19} color="#FFFFFF" /></View>
          <View style={{ flex: 1 }}>
            <Text style={styles.floatName}>Real people, real moments</Text>
            <Text style={styles.floatMeta}>No filler feeds. What you see is live.</Text>
          </View>
          <Ionicons name="sparkles" size={18} color={colors.violetLight} />
        </View>
        <View style={styles.promiseList}>
          <View style={styles.promiseRow}>
            <Ionicons name="play-circle-outline" size={16} color={colors.amber} />
            <Text style={styles.promiseText}>Watch PeerTube videos without leaving Vyzu</Text>
          </View>
          <View style={styles.promiseRow}>
            <Ionicons name="chatbubble-ellipses-outline" size={15} color={colors.cyan} />
            <Text style={styles.promiseText}>Like, comment, and bookmark right in the app</Text>
          </View>
          <View style={styles.promiseRow}>
            <Ionicons name="lock-closed-outline" size={15} color={colors.violetLight} />
            <Text style={styles.promiseText}>Your saved items stay in your encrypted vault</Text>
          </View>
        </View>
      </View>
      <View style={styles.authSocialProof}><Text style={styles.proofText}>Private by design · Built for real people.</Text></View>
    </Animated.View>
  );
});

const AuthFooter = memo(function AuthFooter({ isCompact }: { isCompact: boolean }) {
  return (
    <View style={[styles.authFooter, isCompact && styles.authFooterCompact]}>
      <BrandHeader subtitle=" " />
      <Text style={styles.footerLegal}>© 2026 Vyzu · Made for the moments that matter</Text>
    </View>
  );
});

/**
 * The auth shell is intentionally stateless: typing is owned by AuthCardPanel,
 * so the backdrop, marketing panel, scroll container and footer never re-render
 * on a keystroke.
 */
export function AuthScreen({
  onPreview,
  onAuthenticated
}: {
  onPreview: () => void;
  onAuthenticated: (result: Awaited<ReturnType<typeof signIn>>) => void | Promise<void>;
}) {
  const { width, height } = useWindowDimensions();
  const isCompact = width < 470;
  const isTiny = width < 350;
  return (
    <View style={[styles.authRoot, webShellStyle]}>
      <AuthBackdrop />
      <AmbientBackground />
      <KeyboardAvoidingView style={[styles.authKeyboard, styles.authAboveAmbient]} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView
          style={[styles.authScrollView, webVerticalScrollStyle]}
          contentContainerStyle={[styles.authScroll, isCompact && styles.authScrollCompact, { paddingHorizontal: isTiny ? 12 : isCompact ? 18 : 36, paddingTop: Math.min(isCompact ? 28 : 30, height * 0.05) }]}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "none"}
          automaticallyAdjustKeyboardInsets={Platform.OS === "ios"}
        >
          <View style={[styles.authMain, !isCompact && styles.authMainWide]}>
            {!isCompact ? <AuthStory /> : null}
            <AuthCardPanel isCompact={isCompact} isTiny={isTiny} onPreview={onPreview} onAuthenticated={onAuthenticated} />
          </View>
          <AuthFooter isCompact={isCompact} />
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  splash: { flex: 1, backgroundColor: colors.background, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  splashOrb: { position: "absolute", width: 340, height: 340, borderRadius: 200, opacity: 0.18 },
  splashOrbViolet: { backgroundColor: colors.violet, top: "23%", left: -180 },
  splashOrbCyan: { backgroundColor: colors.cyan, bottom: "18%", right: -180 },
  splashLogoWrap: { width: 170, height: 170, alignItems: "center", justifyContent: "center" },
  splashGlow: { position: "absolute", width: 142, height: 142, borderRadius: 80, backgroundColor: colors.violet, opacity: 0.13 },
  splashRingOuter: { ...StyleSheet.absoluteFill, borderRadius: 100, borderColor: "rgba(124,58,237,0.28)", borderWidth: 1 },
  splashOrbit: { ...StyleSheet.absoluteFill, borderRadius: 100, borderColor: "rgba(6,182,212,0.34)", borderTopColor: "transparent", borderLeftColor: "transparent", borderWidth: 1 },
  splashOrbitDot: { position: "absolute", width: 7, height: 7, right: 24, top: 20, borderRadius: 4, backgroundColor: colors.cyan, shadowColor: colors.cyan, shadowOpacity: 0.8, shadowRadius: 8 },
  splashWordmark: { alignItems: "center", marginTop: 16 },
  splashName: { color: colors.text, fontSize: 44, fontWeight: "800", letterSpacing: -2 },
  splashTagline: { color: colors.textMuted, fontSize: 13, marginTop: 5, letterSpacing: 0.6 },
  splashFooter: { position: "absolute", bottom: 42, flexDirection: "row", alignItems: "center", gap: 8 },
  splashDot: { width: 6, height: 6, borderRadius: 4, backgroundColor: colors.cyan },
  splashFooterText: { color: colors.textQuiet, fontSize: 11 },
  authRoot: { flex: 1, minHeight: 0, backgroundColor: colors.background, overflow: "hidden" },
  authGlow: { position: "absolute", borderRadius: 999, opacity: 0.16 },
  authGlowTop: { width: 440, height: 440, backgroundColor: colors.violet, top: -300, left: "24%" },
  authGlowSide: { width: 340, height: 340, backgroundColor: colors.cyan, bottom: -240, right: -180, opacity: 0.1 },
  floatingSparkOne: { position: "absolute", width: 5, height: 5, borderRadius: 3, backgroundColor: colors.cyan, top: "18%", right: "17%", opacity: 0.72 },
  floatingSparkTwo: { position: "absolute", width: 4, height: 4, borderRadius: 2, backgroundColor: colors.violetLight, bottom: "19%", left: "11%", opacity: 0.7 },
  authKeyboard: { flex: 1, minHeight: 0 },
  authAboveAmbient: { zIndex: 1 },
  authScrollView: { flex: 1, minHeight: 0 },
  authScroll: { minHeight: "100%", justifyContent: "space-between", alignItems: "center", paddingHorizontal: 36, paddingTop: 30, paddingBottom: 20 },
  authScrollCompact: { paddingHorizontal: 18, paddingTop: 28, paddingBottom: 16 },
  authMain: { width: "100%", maxWidth: 470, flexGrow: 1, justifyContent: "center" },
  authMainWide: { maxWidth: 1120, flexDirection: "row", alignItems: "center", gap: 70 },
  authStory: { flex: 1, maxWidth: 480, paddingVertical: 28 },
  authHeroCopy: { marginTop: 46, marginBottom: 28 },
  heroEyebrowRow: { flexDirection: "row", alignItems: "center", marginBottom: 16 },
  heroEyebrow: { color: colors.textMuted, fontSize: 12, fontWeight: "600", letterSpacing: 0.4 },
  liveDot: { width: 7, height: 7, backgroundColor: colors.green, borderRadius: 4, marginRight: 7 },
  heroTitle: { color: colors.text, fontSize: 53, lineHeight: 59, fontWeight: "800", letterSpacing: -2.7 },
  heroAccent: { color: colors.violetLight },
  heroDescription: { color: colors.textMuted, fontSize: 15, lineHeight: 24, marginTop: 19, maxWidth: 425 },
  creatorFloatCard: { overflow: "hidden", borderWidth: 1, borderColor: colors.borderStrong, borderRadius: radius.lg, padding: 18, maxWidth: 385 },
  floatCardTop: { flexDirection: "row", alignItems: "center", gap: 10 },
  floatAvatar: { width: 38, height: 38, borderRadius: 13, backgroundColor: "#6D28D9", alignItems: "center", justifyContent: "center" },
  floatAvatarText: { color: "#FFFFFF", fontWeight: "800", fontSize: 16 },
  floatName: { color: colors.text, fontSize: 13, fontWeight: "700" },
  floatMeta: { color: colors.textMuted, fontSize: 10, marginTop: 2 },
  floatArtwork: { height: 136, borderRadius: 18, marginTop: 15, overflow: "hidden", backgroundColor: "#211333", justifyContent: "center", paddingHorizontal: 24 },
  artShapeOne: { position: "absolute", width: 130, height: 130, borderRadius: 80, backgroundColor: "#7C3AED", opacity: 0.8, right: 20, top: 8 },
  artShapeTwo: { position: "absolute", width: 100, height: 100, borderRadius: 30, backgroundColor: "#06B6D4", opacity: 0.74, right: 90, top: 45, transform: [{ rotate: "32deg" }] },
  artworkText: { color: "#FFFFFF", fontSize: 23, lineHeight: 24, fontWeight: "900", letterSpacing: 1.3, textShadowColor: "#09090B", textShadowRadius: 14 },
  floatCardBottom: { marginTop: 14, flexDirection: "row", justifyContent: "space-between" },
  promiseList: { marginTop: 15, gap: 10 },
  promiseRow: { flexDirection: "row", alignItems: "center", gap: 9 },
  promiseText: { flex: 1, color: colors.textMuted, fontSize: 11, lineHeight: 15 },
  authSocialProof: { flexDirection: "row", alignItems: "center", gap: 13, marginTop: 22 },
  proofFaces: { flexDirection: "row", paddingLeft: 2 },
  proofFace: { width: 21, height: 21, borderRadius: 12, borderWidth: 2, borderColor: colors.background, marginLeft: -3 },
  proofText: { color: colors.textQuiet, fontSize: 11 },
  authCardWrap: { width: "100%" },
  authCardWrapWide: { maxWidth: 430, flexShrink: 0 },
  authCard: { padding: 27, backgroundColor: "rgba(17,17,22,0.68)" },
  authCardTiny: { padding: 18 },
  authCardBrand: { alignItems: "center", marginBottom: 22 },
  cardBrandName: { color: colors.text, fontSize: 24, fontWeight: "800", marginTop: 6, letterSpacing: -0.8 },
  cardEyebrow: { color: colors.violetLight, fontSize: 10, letterSpacing: 1.6, fontWeight: "800", alignSelf: "flex-start", marginBottom: 7 },
  cardHeadline: { color: colors.text, fontSize: 25, fontWeight: "700", letterSpacing: -0.8, marginTop: 9 },
  cardSubhead: { color: colors.textMuted, fontSize: 12, marginTop: 5 },
  authModeSwitch: { flexDirection: "row", padding: 4, borderRadius: 14, backgroundColor: "#0A0A0D", borderWidth: 1, borderColor: colors.border, marginBottom: 18 },
  modeButton: { flex: 1, height: 38, borderRadius: 11, alignItems: "center", justifyContent: "center" },
  modeButtonActive: { backgroundColor: "#23212A", borderWidth: 1, borderColor: "rgba(167,139,250,0.16)" },
  modeText: { color: colors.textQuiet, fontSize: 12, fontWeight: "600" },
  modeTextActive: { color: colors.text },
  fields: { gap: 11 },
  nameRow: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  nameRowCompact: { flexDirection: "column", alignItems: "stretch" },
  nameField: { flex: 1, minWidth: 0 },
  privacyHint: { color: colors.textQuiet, fontSize: 9.5, lineHeight: 14, marginTop: -3, paddingHorizontal: 2 },
  atSymbol: { color: colors.textMuted, fontWeight: "700" },
  eyeToggle: { position: "absolute", right: 14, top: 21, zIndex: 2 },
  strengthWrap: { marginTop: -4, gap: 6 },
  strengthBars: { flexDirection: "row", gap: 5 },
  strengthBar: { height: 3, borderRadius: 3, flex: 1, backgroundColor: "#2B2B33" },
  strengthText: { color: colors.textQuiet, fontSize: 10 },
  forgotButton: { alignSelf: "flex-end", marginTop: 11, marginBottom: 15 },
  forgotText: { color: colors.violetLight, fontSize: 11, fontWeight: "600" },
  otpSentRow: { flexDirection: "row", alignItems: "center", gap: 10, padding: 11, borderRadius: 12, backgroundColor: "rgba(124,58,237,0.09)", borderWidth: 1, borderColor: "rgba(167,139,250,0.2)" },
  otpSentIcon: { width: 32, height: 32, borderRadius: 10, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(124,58,237,0.16)" },
  otpSentCopy: { flex: 1, minWidth: 0 },
  otpSentLabel: { color: colors.textQuiet, fontSize: 9, fontWeight: "700", letterSpacing: 0.6, textTransform: "uppercase" },
  otpSentEmail: { color: colors.text, fontSize: 12, fontWeight: "600", marginTop: 2 },
  otpHint: { color: colors.textQuiet, fontSize: 10, lineHeight: 15, paddingHorizontal: 2 },
  messageSlot: { minHeight: 58, justifyContent: "center", paddingTop: 8 },
  otpNoticeBox: { flexDirection: "row", alignItems: "center", gap: 8, padding: 11, borderRadius: 12, backgroundColor: "rgba(6,182,212,0.08)", borderWidth: 1, borderColor: "rgba(6,182,212,0.2)" },
  otpNoticeText: { color: colors.textMuted, fontSize: 10.5, flex: 1, lineHeight: 15 },
  otpBackButton: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, marginTop: 13, paddingVertical: 4 },
  otpBackText: { color: colors.textMuted, fontSize: 11, fontWeight: "600" },
  emailOtpButton: { marginTop: 12 },
  pnStartButton: { marginTop: 10 },
  pnSentRow: { flexDirection: "row", alignItems: "center", gap: 10, padding: 11, borderRadius: 12, backgroundColor: "rgba(250,204,21,0.07)", borderWidth: 1, borderColor: "rgba(250,204,21,0.2)" },
  pnSentValue: { color: colors.text, fontSize: 13, fontWeight: "700", marginTop: 2, letterSpacing: 0.4 },
  pnNoticeBox: { flexDirection: "row", alignItems: "center", gap: 8, padding: 11, borderRadius: 12, backgroundColor: "rgba(250,204,21,0.06)", borderWidth: 1, borderColor: "rgba(250,204,21,0.18)" },
  emailOtpHint: { color: colors.textQuiet, fontSize: 9.5, lineHeight: 14, textAlign: "center", marginTop: 7 },
  resendRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: 14, paddingHorizontal: 2 },
  resendText: { color: colors.violetLight, fontSize: 11, fontWeight: "600" },
  resendTextDisabled: { color: colors.textQuiet },
  errorBox: { flexDirection: "row", alignItems: "center", gap: 8, padding: 11, borderRadius: 12, backgroundColor: "rgba(251,113,133,0.09)", borderWidth: 1, borderColor: "rgba(251,113,133,0.2)" },
  errorText: { color: "#FDA4AF", fontSize: 11, flex: 1, lineHeight: 16 },
  verificationActions: { gap: 8 },
  orRow: { flexDirection: "row", alignItems: "center", gap: 10, marginVertical: 19 },
  orRule: { height: 1, backgroundColor: colors.border, flex: 1 },
  orText: { color: colors.textQuiet, fontSize: 9, fontWeight: "700", letterSpacing: 1.1 },
  providerRow: { flexDirection: "row", gap: 10 },
  providerRowTiny: { flexDirection: "column", gap: 8 },
  providerButtonTiny: { width: "100%" },
  googleG: { color: colors.text, fontSize: 17, fontWeight: "800" },
  phoneButton: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, marginTop: 15, paddingVertical: 4 },
  phoneButtonText: { color: colors.textMuted, fontSize: 12, fontWeight: "600" },
  legal: { color: colors.textQuiet, fontSize: 9, lineHeight: 15, textAlign: "center", marginTop: 20 },
  legalLink: { color: colors.textMuted, textDecorationLine: "underline" },
  previewButton: { marginTop: 15 },
  previewHint: { color: colors.textQuiet, fontSize: 10, textAlign: "center", marginTop: -5 },
  authFooter: { width: "100%", maxWidth: 1120, flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingTop: 16 },
  authFooterCompact: { flexWrap: "wrap", justifyContent: "center", rowGap: 6 },
  footerLegal: { color: colors.textQuiet, fontSize: 10, textAlign: "center" }
});
