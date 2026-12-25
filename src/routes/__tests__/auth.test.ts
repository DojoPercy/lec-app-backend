import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import fs from "fs";
import path from "path";
import { Hono } from "hono";
import { eq, like } from "drizzle-orm";

// Runs every auth route against an in-memory Postgres (PGlite) with all
// migrations applied. No real database or email is touched: createDb is
// mocked and Resend is replaced by a fetch stub.
const pg = vi.hoisted(() => ({ db: null as unknown, client: null as unknown }));

vi.mock("../../db", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  const schema = await import("../../db/schema");
  const relations = await import("../../db/relations");
  const client = new PGlite();
  pg.client = client;
  pg.db = drizzle(client, { schema: { ...schema, ...relations } });
  return { createDb: () => pg.db };
});

import authRouter from "../auth";
import usersRouter from "../users";
import { createDb } from "../../db";
import { authThrottle, passwordResets, refreshTokens, users } from "../../db/schema";
import { generateResetCode, hashResetCode, MAX_CODE_CHECKS, timingSafeEqual } from "../../lib/reset-code";
import type { PGlite } from "@electric-sql/pglite";

const JWT_SECRET = "test-secret";
const EMAIL_ENV = { RESEND_API_KEY: "re_test", EMAIL_FROM: "WTGF <support@example.org>" };

let env: Record<string, string | undefined> = {};

function createTestApp() {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.env = { DATABASE_URL: "pglite://memory", JWT_SECRET, ...env };
    await next();
  });
  app.route("/api/auth", authRouter);
  app.route("/api/users", usersRouter);
  return app;
}

const app = createTestApp();
const db = () => createDb("") as unknown as ReturnType<typeof createDb>;

type Sent = { to: string[]; subject: string; text: string; html: string; from: string };
let sent: Sent[] = [];
let resendStatus = 200;

let ipCounter = 0;
/** Each test gets its own IP so per-IP limits don't leak between tests. */
let ip = "10.0.0.1";

async function call(method: string, url: string, body?: unknown, token?: string) {
  const res = await app.request(url, {
    method,
    headers: {
      "Content-Type": "application/json",
      "cf-connecting-ip": ip,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, data, headers: res.headers };
}

let emailCounter = 0;
function newEmail() {
  emailCounter++;
  return `user${emailCounter}@example.org`;
}

async function signup(email: string, password = "Password1") {
  return call("POST", "/api/auth/signup", {
    firstName: "Ama",
    lastName: "Mensah",
    email,
    password,
    confirmPassword: password,
  });
}

function lastCode(): string {
  const text = sent.at(-1)?.text ?? "";
  const match = text.match(/\b(\d{6})\b/);
  if (!match) throw new Error(`No code in email: ${text}`);
  return match[1];
}

beforeAll(async () => {
  const client = pg.client as PGlite;
  const dir = path.resolve(__dirname, "../../../drizzle");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) {
    const statements = fs
      .readFileSync(path.join(dir, file), "utf8")
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const statement of statements) await client.exec(statement);
  }

  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (!String(url).startsWith("https://api.resend.com/")) throw new Error(`Unexpected fetch ${url}`);
    if (resendStatus !== 200) {
      return new Response(JSON.stringify({ name: "error", message: "boom" }), { status: resendStatus });
    }
    sent.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ id: `em_${sent.length}` }), { status: 200 });
  });
});

beforeEach(() => {
  env = { ...EMAIL_ENV };
  sent = [];
  resendStatus = 200;
  ipCounter++;
  ip = `10.0.${Math.floor(ipCounter / 250)}.${ipCounter % 250}`;
});

describe("reset codes", () => {
  it("are always 6 digits", () => {
    for (let i = 0; i < 2000; i++) expect(generateResetCode()).toMatch(/^\d{6}$/);
  });

  it("hash differently per email and secret", async () => {
    const a = await hashResetCode("s1", "a@x.org", "123456");
    expect(a).toHaveLength(64);
    expect(a).not.toBe(await hashResetCode("s1", "b@x.org", "123456"));
    expect(a).not.toBe(await hashResetCode("s2", "a@x.org", "123456"));
    expect(timingSafeEqual(a, a)).toBe(true);
    const flipped = a.slice(0, -1) + (a.endsWith("0") ? "1" : "0");
    expect(timingSafeEqual(a, flipped)).toBe(false);
  });
});

describe("sign up", () => {
  it("rejects passwords under 8 characters with a clear message", async () => {
    const res = await signup(newEmail(), "short1");
    expect(res.status).toBe(400);
    expect(res.data.error).toBe("Password must be at least 8 characters");
  });

  it("rejects mismatched confirmation", async () => {
    const res = await call("POST", "/api/auth/signup", {
      firstName: "A",
      lastName: "B",
      email: newEmail(),
      password: "Password1",
      confirmPassword: "Password2",
    });
    expect(res.status).toBe(400);
    expect(res.data.error).toBe("Passwords do not match");
  });

  it("rejects an invalid email", async () => {
    const res = await signup("not-an-email");
    expect(res.status).toBe(400);
    expect(res.data.error).toBe("Enter a valid email address");
  });

  it("creates the account with a normalised email and returns tokens", async () => {
    const email = newEmail();
    const res = await signup(`  ${email.toUpperCase()} `);
    expect(res.status).toBe(201);
    expect(res.data.token).toBeTruthy();
    expect(res.data.refreshToken).toBeTruthy();
    expect((res.data.user as { email: string }).email).toBe(email);
    expect(res.data.user).not.toHaveProperty("password");
  });

  it("refuses a second account for the same email, whatever the case", async () => {
    const email = newEmail();
    await signup(email);
    const res = await signup(email.toUpperCase());
    expect(res.status).toBe(409);
  });
});

describe("sign in", () => {
  it("works with the right password and any email case", async () => {
    const email = newEmail();
    await signup(email);
    const res = await call("POST", "/api/auth/signin", { email: email.toUpperCase(), password: "Password1" });
    expect(res.status).toBe(200);
    expect(res.data.token).toBeTruthy();
  });

  it("gives the same error for a wrong password and an unknown email", async () => {
    const email = newEmail();
    await signup(email);
    const wrong = await call("POST", "/api/auth/signin", { email, password: "nope-nope" });
    const unknown = await call("POST", "/api/auth/signin", { email: newEmail(), password: "nope-nope" });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.data.error).toBe(unknown.data.error);
  });

  it("rejects an empty password", async () => {
    const res = await call("POST", "/api/auth/signin", { email: newEmail(), password: "" });
    expect(res.status).toBe(400);
  });

  it("pauses an account after 10 wrong passwords, even for the right one", async () => {
    const email = newEmail();
    await signup(email);
    for (let i = 0; i < 10; i++) {
      expect((await call("POST", "/api/auth/signin", { email, password: `wrong-${i}` })).status).toBe(401);
    }
    const locked = await call("POST", "/api/auth/signin", { email, password: "Password1" });
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(String(locked.data.error)).toMatch(/Try again in \d+ minutes?/);
  });

  it("a successful sign-in resets the failure count", async () => {
    const email = newEmail();
    await signup(email);
    for (let i = 0; i < 9; i++) await call("POST", "/api/auth/signin", { email, password: "wrong-pass" });
    expect((await call("POST", "/api/auth/signin", { email, password: "Password1" })).status).toBe(200);
    for (let i = 0; i < 9; i++) await call("POST", "/api/auth/signin", { email, password: "wrong-pass" });
    expect((await call("POST", "/api/auth/signin", { email, password: "Password1" })).status).toBe(200);
  });
});

describe("forgot password", () => {
  it("answers 503 when email isn't configured, instead of pretending", async () => {
    env = {};
    const email = newEmail();
    await signup(email);
    const res = await call("POST", "/api/auth/forgot-password", { email });
    expect(res.status).toBe(503);
    expect(sent).toHaveLength(0);
  });

  it("gives the same answer for an unknown email and sends nothing", async () => {
    const res = await call("POST", "/api/auth/forgot-password", { email: newEmail() });
    expect(res.status).toBe(200);
    expect(res.data.resendAfterSeconds).toBe(60);
    expect(sent).toHaveLength(0);
  });

  it("emails a 6-digit code and stores only its hash", async () => {
    const email = newEmail();
    await signup(email);
    const res = await call("POST", "/api/auth/forgot-password", { email: email.toUpperCase() });
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toEqual([email]);
    expect(sent[0].from).toBe(EMAIL_ENV.EMAIL_FROM);
    expect(sent[0].subject).toContain("WTGF");
    expect(sent[0].html).toContain("Ama");
    const code = lastCode();
    const [row] = await db().select().from(passwordResets).where(eq(passwordResets.email, email));
    expect(row.code).toHaveLength(64);
    expect(row.code).not.toContain(code);
  });

  it("allows one code a minute per email", async () => {
    const email = newEmail();
    await signup(email);
    expect((await call("POST", "/api/auth/forgot-password", { email })).status).toBe(200);
    const again = await call("POST", "/api/auth/forgot-password", { email });
    expect(again.status).toBe(429);
    expect(again.data.retryAfterSeconds).toBeGreaterThan(0);
    expect(sent).toHaveLength(1);
  });

  it("reports a failed send, leaves no code behind and allows an immediate retry", async () => {
    const email = newEmail();
    await signup(email);
    resendStatus = 500;
    const res = await call("POST", "/api/auth/forgot-password", { email });
    expect(res.status).toBe(503);
    expect(await db().select().from(passwordResets).where(eq(passwordResets.email, email))).toHaveLength(0);
    resendStatus = 200;
    expect((await call("POST", "/api/auth/forgot-password", { email })).status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it("a new code replaces the previous one", async () => {
    const email = newEmail();
    await signup(email);
    await call("POST", "/api/auth/forgot-password", { email });
    const first = lastCode();
    // Skip the one-a-minute wait.
    await db().delete(authThrottle).where(like(authThrottle.key, "reset:email:1m:%"));
    await call("POST", "/api/auth/forgot-password", { email });
    const second = lastCode();
    if (first !== second) {
      const old = await call("POST", "/api/auth/verify-reset-code", { email, code: first });
      expect(old.status).toBe(400);
    }
    expect((await call("POST", "/api/auth/verify-reset-code", { email, code: second })).data.valid).toBe(true);
  });
});

describe("verify code and reset password", () => {
  async function requestCode() {
    const email = newEmail();
    const signed = await signup(email);
    await call("POST", "/api/auth/forgot-password", { email });
    return { email, code: lastCode(), refreshToken: signed.data.refreshToken as string };
  }

  function wrongCode(code: string) {
    return code === "000000" ? "111111" : "000000";
  }

  it("rejects codes that aren't 6 digits with a clear message", async () => {
    const { email } = await requestCode();
    for (const bad of ["1234", "12345a", "1234567", ""]) {
      const res = await call("POST", "/api/auth/verify-reset-code", { email, code: bad });
      expect(res.status).toBe(400);
      expect(res.data.error).toBe("Enter the 6-digit code from the email");
    }
  });

  it("accepts the right code and says how many tries are left after a wrong one", async () => {
    const { email, code } = await requestCode();
    const wrong = await call("POST", "/api/auth/verify-reset-code", { email, code: wrongCode(code) });
    expect(wrong.status).toBe(400);
    expect(wrong.data.reason).toBe("invalid");
    // One check is kept back for the final reset-password call.
    expect(wrong.data.attemptsRemaining).toBe(MAX_CODE_CHECKS - 2);
    const right = await call("POST", "/api/auth/verify-reset-code", { email, code });
    expect(right.status).toBe(200);
    expect(right.data.valid).toBe(true);
  });

  it("resets the password, signs out every session and can't be reused", async () => {
    const { email, code, refreshToken } = await requestCode();
    expect((await call("POST", "/api/auth/verify-reset-code", { email, code })).status).toBe(200);

    const short = await call("POST", "/api/auth/reset-password", { email, code, newPassword: "short" });
    expect(short.status).toBe(400);
    expect(short.data.error).toBe("Password must be at least 8 characters");

    const res = await call("POST", "/api/auth/reset-password", { email, code, newPassword: "NewPassword2" });
    expect(res.status).toBe(200);

    expect((await call("POST", "/api/auth/signin", { email, password: "Password1" })).status).toBe(401);
    expect((await call("POST", "/api/auth/signin", { email, password: "NewPassword2" })).status).toBe(200);
    expect((await call("POST", "/api/auth/refresh", { refreshToken })).status).toBe(401);

    const reused = await call("POST", "/api/auth/reset-password", { email, code, newPassword: "Another3pass" });
    expect(reused.status).toBe(400);
  });

  it("locks the code after too many wrong tries, even if the right one follows", async () => {
    const { email, code } = await requestCode();
    let last;
    for (let i = 0; i < MAX_CODE_CHECKS; i++) {
      last = await call("POST", "/api/auth/verify-reset-code", { email, code: wrongCode(code) });
    }
    expect(last!.data.reason).toBe("too_many_attempts");
    const right = await call("POST", "/api/auth/reset-password", { email, code, newPassword: "NewPassword2" });
    expect(right.status).toBe(400);
    expect(right.data.reason).toBe("too_many_attempts");
  });

  it("rejects an expired code", async () => {
    const { email, code } = await requestCode();
    await db()
      .update(passwordResets)
      .set({ expiresAt: new Date(Date.now() - 60_000).toISOString() })
      .where(eq(passwordResets.email, email));
    const res = await call("POST", "/api/auth/verify-reset-code", { email, code });
    expect(res.status).toBe(400);
    expect(res.data.reason).toBe("expired");
  });

  it("rejects a code for an email that never asked for one", async () => {
    const res = await call("POST", "/api/auth/verify-reset-code", { email: newEmail(), code: "123456" });
    expect(res.status).toBe(400);
    expect(res.data.reason).toBe("no_code");
  });

  it("lets a locked-out user sign in right after resetting", async () => {
    const { email, code } = await requestCode();
    for (let i = 0; i < 10; i++) await call("POST", "/api/auth/signin", { email, password: "wrong-pass" });
    expect((await call("POST", "/api/auth/signin", { email, password: "Password1" })).status).toBe(429);
    await call("POST", "/api/auth/reset-password", { email, code, newPassword: "NewPassword2" });
    expect((await call("POST", "/api/auth/signin", { email, password: "NewPassword2" })).status).toBe(200);
  });
});

describe("sessions", () => {
  it("rotates refresh tokens and logout ends the session", async () => {
    const { data } = await signup(newEmail());
    const first = data.refreshToken as string;
    const refreshed = await call("POST", "/api/auth/refresh", { refreshToken: first });
    expect(refreshed.status).toBe(200);
    expect((await call("POST", "/api/auth/refresh", { refreshToken: first })).status).toBe(401);
    const second = refreshed.data.refreshToken as string;
    expect((await call("POST", "/api/auth/logout", { refreshToken: second })).status).toBe(200);
    expect((await call("POST", "/api/auth/refresh", { refreshToken: second })).status).toBe(401);
  });
});

describe("change password", () => {
  it("needs the current password and a different new one", async () => {
    const { data } = await signup(newEmail());
    const token = data.token as string;
    const wrong = await call("PUT", "/api/users/me/password", { currentPassword: "nope-nope", newPassword: "NewPassword2" }, token);
    expect(wrong.status).toBe(400);
    expect(wrong.data.error).toBe("Your current password is incorrect");
    const same = await call("PUT", "/api/users/me/password", { currentPassword: "Password1", newPassword: "Password1" }, token);
    expect(same.status).toBe(400);
    const short = await call("PUT", "/api/users/me/password", { currentPassword: "Password1", newPassword: "short" }, token);
    expect(short.status).toBe(400);
  });

  it("changes it, signs out other sessions and returns fresh tokens", async () => {
    const email = newEmail();
    const { data } = await signup(email);
    // A second device; its refresh after the change must not end this device's new session.
    const other = await call("POST", "/api/auth/signin", { email, password: "Password1" });
    const res = await call("PUT", "/api/users/me/password", { currentPassword: "Password1", newPassword: "NewPassword2" }, data.token as string);
    expect(res.status).toBe(200);
    expect(res.data.token).toBeTruthy();
    expect((await call("POST", "/api/auth/refresh", { refreshToken: data.refreshToken })).status).toBe(401);
    expect((await call("POST", "/api/auth/refresh", { refreshToken: other.data.refreshToken })).status).toBe(401);
    expect((await call("POST", "/api/auth/refresh", { refreshToken: res.data.refreshToken })).status).toBe(200);
    expect((await call("POST", "/api/auth/signin", { email, password: "NewPassword2" })).status).toBe(200);
  });

  it("requires sign-in", async () => {
    const res = await call("PUT", "/api/users/me/password", { currentPassword: "a", newPassword: "NewPassword2" });
    expect(res.status).toBe(401);
  });
});

describe("delete account", () => {
  it("needs the right password", async () => {
    const email = newEmail();
    const { data } = await signup(email);
    const res = await call("DELETE", "/api/users/me", { password: "nope-nope" }, data.token as string);
    expect(res.status).toBe(400);
    expect((await call("POST", "/api/auth/signin", { email, password: "Password1" })).status).toBe(200);
  });

  it("deletes the account and its sessions; the email can sign up again", async () => {
    const email = newEmail();
    const { data } = await signup(email);
    const userId = (data.user as { id: string }).id;
    const res = await call("DELETE", "/api/users/me", { password: "Password1" }, data.token as string);
    expect(res.status).toBe(200);
    expect(await db().select().from(users).where(eq(users.id, userId))).toHaveLength(0);
    expect(await db().select().from(refreshTokens).where(eq(refreshTokens.userId, userId))).toHaveLength(0);
    expect((await call("POST", "/api/auth/signin", { email, password: "Password1" })).status).toBe(401);
    expect((await signup(email)).status).toBe(201);
  });
});
