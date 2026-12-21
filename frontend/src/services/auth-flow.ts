/**
 * Pure helpers for the password auth flow. Kept free of React Native imports
 * so the validation and error-message rules can be unit tested directly.
 */

export const PASSWORD_MIN_LENGTH = 10;
export const USERNAME_MIN_LENGTH = 3;
export const USERNAME_MAX_LENGTH = 30;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USERNAME_PATTERN = /^[a-zA-Z0-9._]+$/;

export function normalizeAuthEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function normalizeAuthUsername(username: string): string {
  return username.trim().toLowerCase();
}

export function validateSigninInput(input: { email: string; password: string }): string | null {
  const email = normalizeAuthEmail(input.email);
  if (!EMAIL_PATTERN.test(email)) return "Enter a valid email address.";
  if (!input.password) return "Enter your password.";
  return null;
}

export function validateSignupInput(input: {
  username: string;
  displayName: string;
  email: string;
  password: string;
}): string | null {
  const emailError = validateSigninInput({ email: input.email, password: input.password });
  if (emailError) return emailError;
  const username = normalizeAuthUsername(input.username);
  if (username.length < USERNAME_MIN_LENGTH || username.length > USERNAME_MAX_LENGTH) {
    return `Choose a username between ${USERNAME_MIN_LENGTH} and ${USERNAME_MAX_LENGTH} characters.`;
  }
  if (!USERNAME_PATTERN.test(username)) {
    return "Usernames can use letters, numbers, dots, and underscores only.";
  }
  const displayName = input.displayName.trim();
  if (!displayName) return "Enter your name.";
  if (displayName.length > 80) return "Keep your name under 80 characters.";
  if (input.password.length < PASSWORD_MIN_LENGTH) {
    return `Use at least ${PASSWORD_MIN_LENGTH} characters for your password.`;
  }
  if (input.password.length > 128) return "Keep your password under 128 characters.";
  return null;
}

export const PN_OTP_RESEND_SECONDS = 60;
export const PN_OTP_GENERIC_MESSAGE = "If that Permanent Number is registered, a verification code has been sent to its email.";
export const PN_VERIFICATION_GENERIC_ERROR = "Invalid Permanent Number or verification code.";

const PN_PATTERN = /^(?:pn-)?0*([1-9]\d{0,9})$/i;
const PN_OTP_PATTERN = /^\d{6,8}$/;

/**
 * Normalizes what a person typed into the PN field (`PN-23`, `pn-23`, `23`)
 * to the canonical API value `PN-23`. Returns `null` for invalid input.
 */
export function normalizePermanentNumberInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = PN_PATTERN.exec(trimmed);
  if (!match?.[1]) return null;
  const value = Number(match[1]);
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  return `PN-${value}`;
}

/** Keeps only digits while typing a verification code, capped at 8 digits. */
export function sanitizePnOtpInput(raw: string): string {
  return raw.replace(/\D+/g, "").slice(0, 8);
}

export function isValidPnOtpInput(raw: string): boolean {
  return PN_OTP_PATTERN.test(raw.trim());
}

/**
 * PN sign-in errors are deliberately uniform. Any 401 is the server's generic
 * "Invalid Permanent Number or verification code." message, and request-step
 * failures stay behind the same neutral copy so PN existence never leaks.
 */
export function getPnAuthErrorMessage(reason: unknown, step: "request" | "verify"): string {
  const status = reason && typeof reason === "object" && "status" in reason
    ? Number((reason as { status?: unknown }).status)
    : undefined;
  if (status === 429) return "Too many attempts. Wait a few minutes, then try again.";
  if (status === 503) return "Permanent Number sign-in is temporarily unavailable. Try again shortly.";
  if (step === "request") {
    if (status === 400) return "Enter a valid Permanent Number, for example PN-23.";
    return "If that Permanent Number is registered, a verification code has been sent to its email.";
  }
  return PN_VERIFICATION_GENERIC_ERROR;
}

/**
 * Maps API/auth failures for the password flow to actionable copy. Vyzu's
 * backend is the source of truth for password sign-in, and a 401 means the
 * email/password pair is wrong (including accounts that only ever used email
 * codes, which have no password identity yet).
 */
export function getPasswordAuthErrorMessage(reason: unknown, mode: "signin" | "signup"): string {
  const status = reason && typeof reason === "object" && "status" in reason
    ? Number((reason as { status?: unknown }).status)
    : undefined;
  const rawMessage = reason instanceof Error
    ? reason.message.trim()
    : reason && typeof reason === "object" && "message" in reason && typeof reason.message === "string"
      ? reason.message.trim()
      : "";
  const lower = rawMessage.toLowerCase();

  if (status === 401 || /invalid email or password|invalid login credentials/.test(lower)) {
    return "The email or password is incorrect. If you created your account with an email code, use “Continue with email code” instead.";
  }
  if (status === 409) {
    if (/email/i.test(rawMessage)) return rawMessage;
    if (/username|handle/i.test(rawMessage)) return rawMessage;
    return "That username or email is already in use. Try signing in instead.";
  }
  if (status === 429 || /too many/.test(lower)) {
    return "Too many attempts. Wait a few minutes, then try again.";
  }
  if (rawMessage && !/^(request failed|failed to fetch|network request failed)/i.test(rawMessage)) {
    return rawMessage;
  }
  return mode === "signup"
    ? "Could not create your account. Check your connection and try again."
    : "Could not sign in. Check your connection and try again.";
}
