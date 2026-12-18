import assert from "node:assert/strict";
import test from "node:test";
import { generateOtpCode, hashOtp, verifyOtpHash } from "../src/otp.service";

test("email OTP codes are six decimal digits", () => {
  assert.match(generateOtpCode(), /^\d{6}$/);
});

test("OTP hashes are bound to their challenge and code", () => {
  const hash = hashOtp("challenge-1", "042681");
  assert.equal(verifyOtpHash("challenge-1", "042681", hash), true);
  assert.equal(verifyOtpHash("challenge-2", "042681", hash), false);
  assert.equal(verifyOtpHash("challenge-1", "042682", hash), false);
});
