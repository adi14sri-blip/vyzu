import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import nodemailer, { type Transporter } from "nodemailer";
import { config } from "./config";
import { HttpError } from "./errors";

let transporter: Transporter | null = null;

export function generateOtpCode() {
  return randomInt(0, 1_000_000).toString().padStart(6, "0");
}

export function hashOtp(challengeId: string, code: string) {
  const secret = config.OTP_HASH_SECRET ?? config.JWT_ACCESS_SECRET;
  return createHash("sha256").update(`${secret}:${challengeId}:${code}`).digest("hex");
}

export function verifyOtpHash(challengeId: string, code: string, expectedHash: string) {
  const actual = Buffer.from(hashOtp(challengeId, code), "hex");
  const expected = Buffer.from(expectedHash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function isEmailOtpConfigured() {
  return Boolean(config.SMTP_HOST && config.OTP_FROM);
}

export async function sendEmailOtp(destination: string, code: string) {
  if (!isEmailOtpConfigured()) {
    throw new HttpError(503, "Email sign-in is not configured on this server");
  }

  transporter ??= nodemailer.createTransport({
    host: config.SMTP_HOST,
    port: config.SMTP_PORT,
    secure: config.SMTP_SECURE === "true",
    ...(config.SMTP_USER && config.SMTP_PASSWORD
      ? { auth: { user: config.SMTP_USER, pass: config.SMTP_PASSWORD } }
      : {}),
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000
  });

  try {
    await transporter.sendMail({
      from: config.OTP_FROM,
      to: destination,
      subject: "Your Vyzu sign-in code",
      text: `Your Vyzu sign-in code is ${code}. It expires in 10 minutes. If you did not request it, you can ignore this email.`
    });
  } catch (error) {
    console.error("Email OTP delivery failed:", error);
    throw new HttpError(503, "Email delivery is temporarily unavailable");
  }
}
