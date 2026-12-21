import assert from "node:assert/strict";
import test from "node:test";
import {
  PASSWORD_MIN_LENGTH,
  getPasswordAuthErrorMessage,
  normalizeAuthEmail,
  normalizeAuthUsername,
  validateSigninInput,
  validateSignupInput
} from "../src/services/auth-flow";

test("password sign-in validation normalizes email and rejects empty credentials", () => {
  assert.equal(normalizeAuthEmail("  Person@Example.COM "), "person@example.com");
  assert.equal(validateSigninInput({ email: "person@example.com", password: "secret" }), null);
  assert.equal(validateSigninInput({ email: "not-an-email", password: "secret" }), "Enter a valid email address.");
  assert.equal(validateSigninInput({ email: "person@example.com", password: "" }), "Enter your password.");
});

test("password sign-up validation enforces handle and password rules before hitting the API", () => {
  assert.equal(normalizeAuthUsername("  Maya.Creates "), "maya.creates");
  const valid = { username: "maya.creates", displayName: "Maya Chen", email: "maya@example.com", password: "x".repeat(PASSWORD_MIN_LENGTH) };
  assert.equal(validateSignupInput(valid), null);
  assert.match(validateSignupInput({ ...valid, username: "m" }) ?? "", /between 3 and 30/);
  assert.match(validateSignupInput({ ...valid, username: "bad handle!" }) ?? "", /letters, numbers, dots, and underscores/);
  assert.match(validateSignupInput({ ...valid, displayName: "   " }) ?? "", /Enter your name/);
  assert.match(validateSignupInput({ ...valid, password: "short" }) ?? "", /at least 10 characters/);
  assert.match(validateSignupInput({ ...valid, email: "broken" }) ?? "", /valid email/);
});

test("password sign-in errors explain backend-only and email-code accounts instead of failing silently", () => {
  assert.match(getPasswordAuthErrorMessage({ status: 401, message: "Invalid email or password" }, "signin"), /incorrect.*email code/i);
  assert.match(getPasswordAuthErrorMessage(new Error("Invalid login credentials"), "signin"), /incorrect/);
  assert.match(getPasswordAuthErrorMessage({ status: 429, message: "Too many requests; try again later" }, "signin"), /Too many attempts/);
  assert.match(getPasswordAuthErrorMessage({ status: 409, message: "An account with this email already exists." }, "signup"), /already exists/);
  assert.match(getPasswordAuthErrorMessage(new TypeError("Failed to fetch"), "signup"), /Could not create your account/);
});

test("a 401 from the backend does not require a Firebase error code to fall back", () => {
  // Regression: Firebase now returns INVALID_LOGIN_CREDENTIALS (not
  // USER_NOT_FOUND) for unknown/legacy accounts. The UI must surface the
  // backend's authoritative 401 and never gate it behind Firebase codes.
  const message = getPasswordAuthErrorMessage({ status: 401, message: "Invalid email or password" }, "signin");
  assert.doesNotMatch(message, /INVALID_LOGIN_CREDENTIALS|Firebase/);
  assert.match(message, /email code/i);
});

test("PN input normalization accepts PN-23, pn-23 and 23 and rejects invalid input", async () => {
  const {
    normalizePermanentNumberInput,
    sanitizePnOtpInput,
    isValidPnOtpInput,
    getPnAuthErrorMessage,
    PN_OTP_GENERIC_MESSAGE,
    PN_VERIFICATION_GENERIC_ERROR
  } = await import("../src/services/auth-flow");

  assert.equal(normalizePermanentNumberInput("PN-23"), "PN-23");
  assert.equal(normalizePermanentNumberInput("pn-23"), "PN-23");
  assert.equal(normalizePermanentNumberInput("23"), "PN-23");
  assert.equal(normalizePermanentNumberInput("  PN-23  "), "PN-23");
  assert.equal(normalizePermanentNumberInput("PN-023"), "PN-23");
  for (const invalid of ["", "0", "PN-0", "-5", "PN--5", "23.5", "PN-abc", "abc", "PN-12345678901"]) {
    assert.equal(normalizePermanentNumberInput(invalid), null, `expected ${invalid} to be rejected`);
  }

  // Paste-friendly verification code: digits only, 6–8 digits.
  assert.equal(sanitizePnOtpInput(" 48-29 13 "), "482913");
  assert.equal(sanitizePnOtpInput("123456789012"), "12345678");
  assert.equal(isValidPnOtpInput("123456"), true);
  assert.equal(isValidPnOtpInput("12345678"), true);
  assert.equal(isValidPnOtpInput("12345"), false);
  assert.equal(isValidPnOtpInput("123456789"), false);

  // Request-step failures stay behind the same neutral copy (no PN enumeration).
  assert.equal(getPnAuthErrorMessage({ status: 500, message: "user not found" }, "request"), PN_OTP_GENERIC_MESSAGE);
  assert.equal(getPnAuthErrorMessage({ status: 404 }, "request"), PN_OTP_GENERIC_MESSAGE);
  assert.equal(getPnAuthErrorMessage({ status: 400 }, "request"), "Enter a valid Permanent Number, for example PN-23.");
  assert.match(getPnAuthErrorMessage({ status: 429 }, "request"), /Too many attempts/);
  // Verify-step failures are always the server's uniform 401 copy.
  assert.equal(getPnAuthErrorMessage({ status: 401, message: "Invalid Permanent Number or verification code." }, "verify"), PN_VERIFICATION_GENERIC_ERROR);
  assert.equal(getPnAuthErrorMessage(new Error("network down"), "verify"), PN_VERIFICATION_GENERIC_ERROR);
  assert.match(getPnAuthErrorMessage({ status: 429 }, "verify"), /Too many attempts/);
  assert.match(getPnAuthErrorMessage({ status: 503 }, "verify"), /temporarily unavailable/);
});
