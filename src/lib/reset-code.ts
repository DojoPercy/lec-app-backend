// Password-reset codes: 6 random digits, emailed to the user. Only an HMAC of
// the code is stored, so a database leak doesn't hand out working codes.

export const RESET_CODE_LENGTH = 6;
/** How long an emailed code works. */
export const RESET_CODE_TTL_MINUTES = 15;
/**
 * Code checks allowed per emailed code, counting the final reset as one.
 * Five wrong tries still leave room for verify + reset with the right code.
 */
export const MAX_CODE_CHECKS = 7;

/** A uniformly random 6-digit code (leading zeros allowed). */
export function generateResetCode(): string {
  const range = 10 ** RESET_CODE_LENGTH;
  // Rejection sampling: drop values that would bias the low codes.
  const limit = Math.floor(0x1_0000_0000 / range) * range;
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) {
      return (buf[0] % range).toString().padStart(RESET_CODE_LENGTH, "0");
    }
  }
}

/** HMAC-SHA256(secret, "email:code") as hex. Email must already be normalised. */
export async function hashResetCode(
  secret: string,
  email: string,
  code: string
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(`password-reset:${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${email}:${code}`)
  );
  return Array.from(new Uint8Array(mac), (b) =>
    b.toString(16).padStart(2, "0")
  ).join("");
}

/** Compare two strings without leaking where they differ through timing. */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}
