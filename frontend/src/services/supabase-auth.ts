import { Platform } from "react-native";

const SUPABASE_URL = (process.env.EXPO_PUBLIC_SUPABASE_URL ?? "").trim().replace(/\/+$/, "");
const SUPABASE_ANON_KEY = (process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY ?? "").trim();
const WEB_REDIRECT_URL = "https://vyzu-web.onrender.com";
const CALLBACK_AUTH_KEYS = new Set([
  "access_token",
  "refresh_token",
  "expires_in",
  "expires_at",
  "token_type",
  "provider_token",
  "type",
  "error",
  "error_code",
  "error_description"
]);

export class SupabaseAuthError extends Error {
  constructor(
    message: string,
    public readonly code?: string,
    public readonly status?: number
  ) {
    super(message);
    this.name = "SupabaseAuthError";
  }
}

export function isSupabaseConfigured(): boolean {
  return Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);
}

export interface SupabaseEmailOtpInput {
  email: string;
  createUser: boolean;
}

export interface SupabaseEmailSession {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
}

interface SupabaseErrorBody {
  error?: string;
  error_description?: string;
  error_code?: string;
  code?: string;
  message?: string;
  msg?: string;
}

function redirectTo(): string | undefined {
  if (Platform.OS !== "web" || typeof window === "undefined") return undefined;
  const origin = window.location.origin;
  return /localhost|127\.0\.0\.1/i.test(origin) ? origin : WEB_REDIRECT_URL;
}

function headers(): HeadersInit {
  return {
    apikey: SUPABASE_ANON_KEY,
    authorization: `Bearer ${SUPABASE_ANON_KEY}`,
    "content-type": "application/json",
    accept: "application/json"
  };
}

function describeSupabaseError(body: SupabaseErrorBody, status: number): SupabaseAuthError {
  const code = body.error_code ?? body.code ?? body.error ?? "";
  const detail = (body.msg ?? body.message ?? body.error_description ?? "").trim();
  if (status === 429 || code === "over_email_send_rate_limit") {
    return new SupabaseAuthError("Too many sign-in emails requested. Wait about a minute, then try again.", code, status);
  }
  if (status === 401 || status === 403 || status === 422) {
    return new SupabaseAuthError("That code is invalid or has expired. Request a new one.", code, status);
  }
  if (/signup.*(disabled|not allowed)|signups not allowed/i.test(`${code} ${detail}`)) {
    return new SupabaseAuthError("New email sign-ups are disabled right now. Try signing in instead.", code, status);
  }
  return new SupabaseAuthError(detail || "Supabase could not complete that request. Try again.", code, status);
}

async function supabaseRequest<T>(path: string, body: unknown, redirect?: string): Promise<T> {
  if (!isSupabaseConfigured()) {
    throw new SupabaseAuthError("Email sign-in is not configured yet. Use password sign-in instead.");
  }
  const url = new URL(`${SUPABASE_URL}${path}`);
  if (redirect) url.searchParams.set("redirect_to", redirect);
  let response: Response;
  try {
    response = await fetch(url.toString(), {
      method: "POST",
      headers: headers(),
      body: JSON.stringify(body)
    });
  } catch {
    throw new SupabaseAuthError("Can’t reach the email sign-in service. Check your connection and try again.");
  }
  if (!response.ok) {
    let errorBody: SupabaseErrorBody = {};
    try {
      errorBody = await response.json() as SupabaseErrorBody;
    } catch {
      // Keep the generic message when Supabase returns a non-JSON error.
    }
    throw describeSupabaseError(errorBody, response.status);
  }
  if (response.status === 204) return undefined as T;
  try {
    return await response.json() as T;
  } catch {
    return undefined as T;
  }
}

/**
 * Sends the Supabase email that contains both a 6-digit code and a magic link.
 * `create_user: true` allows first-time sign-ups from the Create Account flow.
 */
export async function sendSupabaseEmailOtp(input: SupabaseEmailOtpInput): Promise<void> {
  await supabaseRequest<unknown>("/auth/v1/otp", {
    email: input.email.trim().toLowerCase(),
    create_user: input.createUser
  }, redirectTo());
}

/** Exchanges a 6-digit email code for a Supabase session. */
export async function verifySupabaseEmailOtp(input: { email: string; code: string }): Promise<SupabaseEmailSession> {
  const result = await supabaseRequest<{ access_token?: unknown; refresh_token?: unknown; expires_in?: unknown }>(
    "/auth/v1/verify",
    {
      type: "email",
      email: input.email.trim().toLowerCase(),
      token: input.code.trim()
    },
    redirectTo()
  );
  const accessToken = typeof result?.access_token === "string" ? result.access_token : "";
  if (!accessToken) {
    throw new SupabaseAuthError("That code is invalid or has expired. Request a new one.");
  }
  return {
    accessToken,
    refreshToken: typeof result.refresh_token === "string" ? result.refresh_token : undefined,
    expiresIn: typeof result.expires_in === "number" ? result.expires_in : undefined
  };
}

export function getSupabaseAuthMessage(error: unknown): string {
  if (error instanceof SupabaseAuthError) return error.message;
  if (error instanceof Error && /fetch|network|failed/i.test(error.message)) {
    return "Can’t reach the email sign-in service. Check your connection and try again.";
  }
  return error instanceof Error && error.message ? error.message : "Email sign-in could not be completed. Try again.";
}

/**
 * Reads a magic-link return (`#access_token=...` or `?access_token=...`) and
 * immediately removes the auth fragment from the URL so the token is not left
 * in browser history. Returns an error description when Supabase redirected
 * back with a failure instead.
 */
export function readSupabaseCallback(): { accessToken?: string; error?: string } {
  if (Platform.OS !== "web" || typeof window === "undefined") return {};
  const rawHash = window.location.hash.replace(/^#/, "");
  const hash = new URLSearchParams(rawHash);
  const search = new URLSearchParams(window.location.search.replace(/^\?/, ""));
  const accessToken = hash.get("access_token") ?? search.get("access_token") ?? undefined;
  const error = hash.get("error_description") ?? search.get("error_description")
    ?? hash.get("error") ?? search.get("error") ?? undefined;

  if (accessToken || error || hash.has("access_token") || search.has("access_token")) {
    for (const key of CALLBACK_AUTH_KEYS) {
      hash.delete(key);
      search.delete(key);
    }
    const nextSearch = search.toString();
    const nextHash = hash.toString();
    const cleaned = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${nextHash ? `#${nextHash}` : ""}`;
    try {
      window.history.replaceState(null, "", cleaned);
    } catch {
      // Some embedded browsers disallow history updates; the token is still consumed once.
    }
  }

  return { accessToken, error };
}
