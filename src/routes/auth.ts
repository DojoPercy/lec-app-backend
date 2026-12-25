import { Hono, type Context } from "hono";
import { eq, and, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { createDb, type Db } from "../db";
import { users, passwordResets } from "../db/schema";
import { hashPassword, comparePassword, newPassword } from "../lib/password";
import { resolveAffiliation } from "../lib/affiliation";
import {
  issueTokenPair,
  consumeRefreshToken,
  revokeRefreshToken,
  endAllSessions,
} from "../lib/refresh-token";
import {
  generateResetCode,
  hashResetCode,
  normalizeEmail,
  timingSafeEqual,
  MAX_CODE_CHECKS,
  RESET_CODE_LENGTH,
  RESET_CODE_TTL_MINUTES,
} from "../lib/reset-code";
import { clear, hit, keys, LIMITS, peek, waitText, type ThrottleResult } from "../lib/auth-throttle";
import {
  appName,
  isEmailConfigured,
  passwordResetEmail,
  sendEmail,
  type EmailEnv,
} from "../lib/email";

type Env = {
  Bindings: {
    DATABASE_URL: string;
    JWT_SECRET: string;
  } & EmailEnv;
};

const auth = new Hono<Env>();

/** Resend cooldown the app shows on the "Resend code" button. */
const RESEND_AFTER_SECONDS = LIMITS.resetEmailPerMinute.windowSeconds;

// ── Validation ────────────────────────────────────────────────────────────

const email = z.string().trim().min(1, "Enter your email address").email("Enter a valid email address");


const code = z
  .string()
  .trim()
  .regex(new RegExp(`^\\d{${RESET_CODE_LENGTH}}$`), `Enter the ${RESET_CODE_LENGTH}-digit code from the email`);

const signinSchema = z.object({
  email,
  password: z.string().min(1, "Enter your password").max(128),
});

const signupSchema = z
  .object({
    firstName: z.string().trim().min(1, "Enter your first name").max(100),
    lastName: z.string().trim().min(1, "Enter your last name").max(100),
    email,
    password: newPassword,
    confirmPassword: z.string().max(128),
    // "" from older clients means "none".
    branchId: z.preprocess((v) => (v === "" ? null : v), z.string().max(24).nullable().optional()),
    megaCenterId: z.preprocess((v) => (v === "" ? null : v), z.string().uuid().nullable().optional()),
    userLocation: z.string().max(200).nullable().optional(),
  })
  .refine((d) => d.password === d.confirmPassword, {
    message: "Passwords do not match",
    path: ["confirmPassword"],
  });

const forgotPasswordSchema = z.object({ email });

const verifyResetCodeSchema = z.object({ email, code });

const resetPasswordSchema = z.object({ email, code, newPassword });

const refreshSchema = z.object({
  refreshToken: z.string().min(1),
});

// ── Helpers ───────────────────────────────────────────────────────────────

function sanitizeUser(user: typeof users.$inferSelect) {
  const { password, ...safe } = user;
  void password;
  return safe;
}

/** Parse the JSON body with `schema`; on failure the Response to return. */
async function parseBody<T extends z.ZodType>(
  c: Context<Env>,
  schema: T
): Promise<{ data: z.infer<T> } | { error: Response }> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return { error: c.json({ error: "Invalid JSON body" }, 400) };
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return { error: c.json({ error: parsed.error.issues[0].message }, 400) };
  }
  return { data: parsed.data };
}

function clientIp(c: Context<Env>): string {
  return c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
}

function tooMany(c: Context<Env>, t: ThrottleResult, message: string) {
  c.header("Retry-After", String(t.retryAfterSeconds));
  return c.json(
    { error: `${message} Try again in ${waitText(t.retryAfterSeconds)}.`, retryAfterSeconds: t.retryAfterSeconds },
    429
  );
}

// Compared in SQL: expiresAt is a UTC "timestamp without time zone".
const codeExpired = sql<boolean>`${passwordResets.expiresAt} < (now() at time zone 'utc')`;

type CodeCheck =
  | { ok: true }
  | { ok: false; reason: "invalid"; attemptsRemaining: number }
  | { ok: false; reason: "expired" | "too_many_attempts" | "no_code" };

/**
 * Check a reset code, counting the check first (one atomic UPDATE) so
 * parallel guesses can't exceed MAX_CODE_CHECKS.
 */
async function checkResetCode(db: Db, secret: string, emailAddr: string, submitted: string): Promise<CodeCheck> {
  const [row] = await db
    .update(passwordResets)
    .set({ attempts: sql`${passwordResets.attempts} + 1` })
    .where(and(eq(passwordResets.email, emailAddr), lt(passwordResets.attempts, MAX_CODE_CHECKS)))
    .returning({ code: passwordResets.code, attempts: passwordResets.attempts, expired: codeExpired });

  if (!row) {
    const [locked] = await db
      .select({ expired: codeExpired })
      .from(passwordResets)
      .where(eq(passwordResets.email, emailAddr))
      .limit(1);
    if (!locked) return { ok: false, reason: "no_code" };
    if (locked.expired) return { ok: false, reason: "expired" };
    return { ok: false, reason: "too_many_attempts" };
  }

  if (row.expired) return { ok: false, reason: "expired" };

  const expected = await hashResetCode(secret, emailAddr, submitted);
  if (!timingSafeEqual(expected, row.code)) {
    const attemptsRemaining = Math.max(0, MAX_CODE_CHECKS - row.attempts - 1);
    if (attemptsRemaining === 0) return { ok: false, reason: "too_many_attempts" };
    return { ok: false, reason: "invalid", attemptsRemaining };
  }
  return { ok: true };
}

function codeError(c: Context<Env>, result: Exclude<CodeCheck, { ok: true }>) {
  switch (result.reason) {
    case "invalid":
      return c.json(
        {
          valid: false,
          reason: result.reason,
          error: `That code isn't right. ${result.attemptsRemaining} ${result.attemptsRemaining === 1 ? "try" : "tries"} left.`,
          attemptsRemaining: result.attemptsRemaining,
        },
        400
      );
    case "expired":
      return c.json({ valid: false, reason: result.reason, error: "This code has expired. Request a new one." }, 400);
    case "too_many_attempts":
      return c.json(
        { valid: false, reason: result.reason, error: "Too many incorrect tries. Request a new code." },
        400
      );
    case "no_code":
      return c.json(
        { valid: false, reason: result.reason, error: "That code isn't valid. Request a new one." },
        400
      );
  }
}

// ── Sign in / sign up ─────────────────────────────────────────────────────

auth.post("/signin", async (c) => {
  const body = await parseBody(c, signinSchema);
  if ("error" in body) return body.error;

  const emailAddr = normalizeEmail(body.data.email);
  const db = createDb(c.env.DATABASE_URL);

  const ipLimit = await hit(db, keys.signinIp(clientIp(c)), LIMITS.signinPerIp);
  if (!ipLimit.allowed) return tooMany(c, ipLimit, "Too many sign-in attempts.");

  const accountLimit = await peek(db, keys.signinEmail(emailAddr), LIMITS.signinFailuresPerEmail);
  if (!accountLimit.allowed) {
    return tooMany(c, accountLimit, "Too many failed sign-in attempts. Reset your password or wait.");
  }

  const [user] = await db.select().from(users).where(eq(users.email, emailAddr)).limit(1);

  // Same message and a password hash either way, so a wrong email isn't
  // distinguishable from a wrong password.
  let valid = false;
  if (user) valid = await comparePassword(body.data.password, user.password);
  else await hashPassword(body.data.password);

  if (!user || !valid) {
    await hit(db, keys.signinEmail(emailAddr), LIMITS.signinFailuresPerEmail);
    return c.json({ error: "Invalid email or password" }, 401);
  }

  await clear(db, keys.signinEmail(emailAddr));
  const tokens = await issueTokenPair(db, user, c.env.JWT_SECRET);
  return c.json({ ...tokens, user: sanitizeUser(user) });
});

auth.post("/signup", async (c) => {
  const body = await parseBody(c, signupSchema);
  if ("error" in body) return body.error;

  const { firstName, lastName, password, branchId, megaCenterId, userLocation } = body.data;
  const emailAddr = normalizeEmail(body.data.email);
  const db = createDb(c.env.DATABASE_URL);

  const ipLimit = await hit(db, keys.signupIp(clientIp(c)), LIMITS.signupPerIp);
  if (!ipLimit.allowed) return tooMany(c, ipLimit, "Too many accounts created from this network.");

  const affiliation = await resolveAffiliation(db, { branchId, megaCenterId });
  if (!affiliation.ok) {
    return c.json({ error: affiliation.error }, 400);
  }

  const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, emailAddr)).limit(1);
  if (existing) {
    return c.json({ error: "An account with this email already exists. Sign in or reset your password." }, 409);
  }

  const [newUser] = await db
    .insert(users)
    .values({
      firstName,
      lastName,
      email: emailAddr,
      password: await hashPassword(password),
      branch: affiliation.value.branch,
      megaCenter: affiliation.value.megaCenter,
      userLocation: userLocation?.trim() || null,
      role: "student",
    })
    .onConflictDoNothing()
    .returning();

  // Lost a race with a concurrent sign-up for the same email.
  if (!newUser) {
    return c.json({ error: "An account with this email already exists. Sign in or reset your password." }, 409);
  }

  const tokens = await issueTokenPair(db, newUser, c.env.JWT_SECRET);
  return c.json({ ...tokens, user: sanitizeUser(newUser) }, 201);
});

// ── Forgot password ───────────────────────────────────────────────────────

// POST /api/auth/forgot-password - email a 6-digit code. Same answer whether
// or not the account exists.
auth.post("/forgot-password", async (c) => {
  const body = await parseBody(c, forgotPasswordSchema);
  if ("error" in body) return body.error;

  if (!isEmailConfigured(c.env)) {
    console.error("[forgot-password] RESEND_API_KEY / EMAIL_FROM not set; can't send reset codes");
    return c.json({ error: "Password reset isn't available right now. Please try again later." }, 503);
  }

  const emailAddr = normalizeEmail(body.data.email);
  const db = createDb(c.env.DATABASE_URL);

  const ipLimit = await hit(db, keys.resetIp(clientIp(c)), LIMITS.resetEmailPerIp);
  if (!ipLimit.allowed) return tooMany(c, ipLimit, "Too many reset requests.");
  const minute = await hit(db, keys.resetEmailMinute(emailAddr), LIMITS.resetEmailPerMinute);
  if (!minute.allowed) return tooMany(c, minute, "A code was just sent. Check your inbox and spam folder.");
  const hour = await hit(db, keys.resetEmailHour(emailAddr), LIMITS.resetEmailPerHour);
  if (!hour.allowed) return tooMany(c, hour, "Too many codes requested for this email.");

  const sent = {
    message: "If an account exists for this email, we've sent a reset code.",
    expiresInMinutes: RESET_CODE_TTL_MINUTES,
    resendAfterSeconds: RESEND_AFTER_SECONDS,
  };

  const [user] = await db
    .select({ id: users.id, firstName: users.firstName })
    .from(users)
    .where(eq(users.email, emailAddr))
    .limit(1);
  if (!user) return c.json(sent);

  const resetCode = generateResetCode();
  const expiresAt = new Date(Date.now() + RESET_CODE_TTL_MINUTES * 60 * 1000).toISOString();

  // A new code replaces any earlier one.
  await db.delete(passwordResets).where(eq(passwordResets.email, emailAddr));
  await db.insert(passwordResets).values({
    email: emailAddr,
    code: await hashResetCode(c.env.JWT_SECRET, emailAddr, resetCode),
    expiresAt,
  });

  const result = await sendEmail(c.env, {
    to: emailAddr,
    ...passwordResetEmail({
      app: appName(c.env),
      firstName: user.firstName,
      code: resetCode,
      minutes: RESET_CODE_TTL_MINUTES,
    }),
  });

  if (!result.ok) {
    console.error("[forgot-password] send failed:", result.error);
    await db.delete(passwordResets).where(eq(passwordResets.email, emailAddr));
    // Let them retry straight away: this attempt didn't reach them.
    await clear(db, keys.resetEmailMinute(emailAddr));
    return c.json({ error: "We couldn't send the email. Please try again in a few minutes." }, 503);
  }

  return c.json(sent);
});

// POST /api/auth/verify-reset-code - check the code before asking for a new
// password. Counts towards the code's tries.
auth.post("/verify-reset-code", async (c) => {
  const body = await parseBody(c, verifyResetCodeSchema);
  if ("error" in body) return body.error;

  const db = createDb(c.env.DATABASE_URL);
  const ipLimit = await hit(db, keys.codeIp(clientIp(c)), LIMITS.codeChecksPerIp);
  if (!ipLimit.allowed) return tooMany(c, ipLimit, "Too many code attempts.");

  const result = await checkResetCode(db, c.env.JWT_SECRET, normalizeEmail(body.data.email), body.data.code);
  if (!result.ok) return codeError(c, result);
  return c.json({ valid: true });
});

// POST /api/auth/reset-password - set a new password with the emailed code.
// Signs the account out everywhere.
auth.post("/reset-password", async (c) => {
  const body = await parseBody(c, resetPasswordSchema);
  if ("error" in body) return body.error;

  const emailAddr = normalizeEmail(body.data.email);
  const db = createDb(c.env.DATABASE_URL);
  const ipLimit = await hit(db, keys.codeIp(clientIp(c)), LIMITS.codeChecksPerIp);
  if (!ipLimit.allowed) return tooMany(c, ipLimit, "Too many code attempts.");

  const result = await checkResetCode(db, c.env.JWT_SECRET, emailAddr, body.data.code);
  if (!result.ok) return codeError(c, result);

  const [user] = await db
    .update(users)
    .set({ password: await hashPassword(body.data.newPassword) })
    .where(eq(users.email, emailAddr))
    .returning({ id: users.id });

  await db.delete(passwordResets).where(eq(passwordResets.email, emailAddr));
  if (!user) return codeError(c, { ok: false, reason: "no_code" });

  await endAllSessions(db, user.id);
  // A locked-out user who resets can sign in straight away.
  await clear(db, keys.signinEmail(emailAddr));

  return c.json({ message: "Your password has been reset. Sign in with your new password." });
});

// ── Sessions ──────────────────────────────────────────────────────────────

// POST /api/auth/refresh - swap a refresh token for a new access + refresh token.
// The old refresh token stops working (rotation).
auth.post("/refresh", async (c) => {
  const body = await parseBody(c, refreshSchema);
  if ("error" in body) return body.error;

  const db = createDb(c.env.DATABASE_URL);
  const result = await consumeRefreshToken(db, body.data.refreshToken);

  if (!result.ok) {
    return c.json({ error: "Session expired. Please sign in again." }, 401);
  }

  const [user] = await db.select().from(users).where(eq(users.id, result.userId)).limit(1);

  if (!user) {
    return c.json({ error: "Session expired. Please sign in again." }, 401);
  }

  const tokens = await issueTokenPair(db, user, c.env.JWT_SECRET);

  return c.json({ ...tokens, user: sanitizeUser(user) });
});

// POST /api/auth/logout - revoke this device's refresh token.
auth.post("/logout", async (c) => {
  const body = await parseBody(c, refreshSchema);
  if ("error" in body) return body.error;

  const db = createDb(c.env.DATABASE_URL);
  await revokeRefreshToken(db, body.data.refreshToken);

  return c.json({ message: "Signed out" });
});

export default auth;
