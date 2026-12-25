import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { createDb, type Db } from "../db";
import { users, passwordResets } from "../db/schema";
import { authGuard } from "../middleware/auth";
import type { JwtPayload } from "../lib/jwt";
import { resolveAffiliation } from "../lib/affiliation";
import { comparePassword, hashPassword, newPassword } from "../lib/password";
import { endAllSessions, issueTokenPair } from "../lib/refresh-token";
import { clear, hit, keys, LIMITS, peek, waitText } from "../lib/auth-throttle";

type Env = {
  Bindings: {
    DATABASE_URL: string;
    JWT_SECRET: string;
  };
  Variables: {
    user: JwtPayload;
  };
};

const usersRouter = new Hono<Env>();

const updateMeSchema = z
  .object({
    firstName: z.string().trim().min(1).max(100),
    lastName: z.string().trim().min(1).max(100),
    userLocation: z.string().trim().max(200).nullable(),
    // Mega center id (users.megaCenter stores the id).
    megaCenter: z.string().uuid().nullable(),
    // Branch id (users.branch). Changing branch needs that branch's mega
    // center too, if it has any.
    branch: z.string().max(24).nullable(),
  })
  .partial()
  .refine((d) => Object.keys(d).length > 0, "Nothing to update");

function sanitize(user: typeof users.$inferSelect) {
  const { password, ...safe } = user;
  void password;
  return safe;
}

// GET /api/users/me
usersRouter.get("/me", authGuard, async (c) => {
  const db = createDb(c.env.DATABASE_URL);
  const [user] = await db.select().from(users).where(eq(users.id, c.get("user").sub)).limit(1);
  if (!user) {
    return c.json({ error: "User not found" }, 404);
  }
  return c.json(sanitize(user));
});

// PATCH /api/users/me - edit profile (name, location, branch, mega center).
// Email and role are not editable here.
usersRouter.patch("/me", authGuard, async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const parsed = updateMeSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0].message }, 400);
  }

  const db = createDb(c.env.DATABASE_URL);
  const { branch, megaCenter, ...rest } = parsed.data;
  const changes: Partial<typeof users.$inferInsert> = rest;

  if (branch !== undefined || megaCenter !== undefined) {
    const [current] = await db
      .select({ branch: users.branch, megaCenter: users.megaCenter })
      .from(users)
      .where(eq(users.id, c.get("user").sub))
      .limit(1);
    if (!current) {
      return c.json({ error: "User not found" }, 404);
    }
    // Only a mega center given: its branch wins. Only a branch given: keep the
    // current mega center if it's the same branch, else one must be picked.
    const affiliation = await resolveAffiliation(db, {
      branchId: branch !== undefined ? branch : megaCenter ? undefined : current.branch,
      megaCenterId:
        megaCenter !== undefined ? megaCenter : branch === current.branch ? current.megaCenter : null,
    });
    if (!affiliation.ok) {
      return c.json({ error: affiliation.error }, 400);
    }
    Object.assign(changes, affiliation.value);
  }

  const [updated] = await db
    .update(users)
    .set(changes)
    .where(eq(users.id, c.get("user").sub))
    .returning();
  if (!updated) {
    return c.json({ error: "User not found" }, 404);
  }
  return c.json(sanitize(updated));
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, "Enter your current password").max(128),
  newPassword,
});

const deleteAccountSchema = z.object({
  password: z.string().min(1, "Enter your password to confirm").max(128),
});

type PasswordCheck =
  | { ok: true; user: typeof users.$inferSelect }
  | { ok: false; status: 400 | 404 | 429; error: string; retryAfterSeconds?: number };

/**
 * Load the signed-in user and check `password`. Wrong passwords count
 * towards the same limit as sign-in, so these routes can't be used to guess.
 */
async function confirmPassword(db: Db, userId: string, password: string): Promise<PasswordCheck> {
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user) return { ok: false, status: 404, error: "User not found" };

  const key = keys.signinEmail(user.email);
  const limit = await peek(db, key, LIMITS.signinFailuresPerEmail);
  if (!limit.allowed) {
    return {
      ok: false,
      status: 429,
      error: `Too many wrong passwords. Try again in ${waitText(limit.retryAfterSeconds)}.`,
      retryAfterSeconds: limit.retryAfterSeconds,
    };
  }
  if (!(await comparePassword(password, user.password))) {
    await hit(db, key, LIMITS.signinFailuresPerEmail);
    return { ok: false, status: 400, error: "Your password is incorrect" };
  }
  return { ok: true, user };
}

// PUT /api/users/me/password - change password with the current one. Other
// devices are signed out; this one gets fresh tokens.
usersRouter.put("/me/password", authGuard, async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const parsed = changePasswordSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0].message }, 400);
  }

  const db = createDb(c.env.DATABASE_URL);
  const check = await confirmPassword(db, c.get("user").sub, parsed.data.currentPassword);
  if (!check.ok) {
    if (check.retryAfterSeconds) c.header("Retry-After", String(check.retryAfterSeconds));
    return c.json({ error: check.status === 400 ? "Your current password is incorrect" : check.error }, check.status);
  }
  if (parsed.data.currentPassword === parsed.data.newPassword) {
    return c.json({ error: "Choose a password different from your current one" }, 400);
  }

  await db
    .update(users)
    .set({ password: await hashPassword(parsed.data.newPassword) })
    .where(eq(users.id, check.user.id));
  await endAllSessions(db, check.user.id);
  await clear(db, keys.signinEmail(check.user.email));

  const tokens = await issueTokenPair(db, check.user, c.env.JWT_SECRET);
  return c.json({ ...tokens, message: "Password changed" });
});

// DELETE /api/users/me - permanently delete the account and its data
// (enrollments, progress, exam attempts, certificates, payments, push tokens,
// sessions: all cascade from users). Needs the password.
usersRouter.delete("/me", authGuard, async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const parsed = deleteAccountSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0].message }, 400);
  }

  const db = createDb(c.env.DATABASE_URL);
  const check = await confirmPassword(db, c.get("user").sub, parsed.data.password);
  if (!check.ok) {
    if (check.retryAfterSeconds) c.header("Retry-After", String(check.retryAfterSeconds));
    return c.json({ error: check.error }, check.status);
  }

  const { id, email } = check.user;
  await db.delete(users).where(eq(users.id, id));
  await db.delete(passwordResets).where(eq(passwordResets.email, email));
  await clear(
    db,
    keys.signinEmail(email),
    keys.resetEmailMinute(email),
    keys.resetEmailHour(email)
  );

  return c.json({ message: "Your account has been deleted" });
});

export default usersRouter;
