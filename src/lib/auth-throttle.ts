import { eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db";
import { authThrottle } from "../db/schema";

// Fixed-window counters kept in Postgres (auth_throttle). Each call is a
// single atomic statement, so concurrent requests can't skip the count.

export type Limit = { limit: number; windowSeconds: number };

export const LIMITS = {
  /** Wrong passwords for one account before sign-in pauses. */
  signinFailuresPerEmail: { limit: 10, windowSeconds: 15 * 60 },
  /** Sign-in attempts from one IP (generous: churches share Wi-Fi / carrier NAT). */
  signinPerIp: { limit: 100, windowSeconds: 15 * 60 },
  signupPerIp: { limit: 20, windowSeconds: 60 * 60 },
  /** Reset emails: one a minute and five an hour per address. */
  resetEmailPerMinute: { limit: 1, windowSeconds: 60 },
  resetEmailPerHour: { limit: 5, windowSeconds: 60 * 60 },
  resetEmailPerIp: { limit: 30, windowSeconds: 60 * 60 },
  /** Reset-code checks from one IP, across all addresses. */
  codeChecksPerIp: { limit: 60, windowSeconds: 60 * 60 },
} satisfies Record<string, Limit>;

export type ThrottleResult = { allowed: boolean; retryAfterSeconds: number };

type Row = { count: number; retryAfter: number };

/** Count one attempt against `key`; not allowed once the window's count passes the limit. */
export async function hit(db: Db, key: string, { limit, windowSeconds }: Limit): Promise<ThrottleResult> {
  const window = sql`(${windowSeconds}::int * interval '1 second')`;
  const result = await db.execute<Row>(sql`
    INSERT INTO "auth_throttle" ("key", "count", "windowStart")
    VALUES (${key}, 1, now())
    ON CONFLICT ("key") DO UPDATE SET
      "count" = CASE WHEN "auth_throttle"."windowStart" <= now() - ${window}
                     THEN 1 ELSE "auth_throttle"."count" + 1 END,
      "windowStart" = CASE WHEN "auth_throttle"."windowStart" <= now() - ${window}
                           THEN now() ELSE "auth_throttle"."windowStart" END
    RETURNING "count",
      GREATEST(0, CEIL(EXTRACT(EPOCH FROM ("windowStart" + ${window} - now()))))::int AS "retryAfter"
  `);
  const row = result.rows[0];
  return { allowed: row.count <= limit, retryAfterSeconds: row.retryAfter };
}

/** Is `key` already at its limit? Does not count an attempt. */
export async function peek(db: Db, key: string, { limit, windowSeconds }: Limit): Promise<ThrottleResult> {
  const window = sql`(${windowSeconds}::int * interval '1 second')`;
  const result = await db.execute<Row>(sql`
    SELECT "count",
      GREATEST(0, CEIL(EXTRACT(EPOCH FROM ("windowStart" + ${window} - now()))))::int AS "retryAfter"
    FROM "auth_throttle"
    WHERE "key" = ${key} AND "windowStart" > now() - ${window}
  `);
  const row = result.rows[0];
  if (!row) return { allowed: true, retryAfterSeconds: 0 };
  return { allowed: row.count < limit, retryAfterSeconds: row.retryAfter };
}

export async function clear(db: Db, ...keys: string[]): Promise<void> {
  if (keys.length === 1) await db.delete(authThrottle).where(eq(authThrottle.key, keys[0]));
  else if (keys.length) await db.delete(authThrottle).where(inArray(authThrottle.key, keys));
}

/** Drop counters whose window ended long ago (run from the cron). */
export async function pruneThrottle(db: Db): Promise<number> {
  const result = await db.execute(sql`
    DELETE FROM "auth_throttle" WHERE "windowStart" < now() - interval '1 day'
  `);
  return result.rowCount ?? 0;
}

/** "3 minutes" / "45 seconds", for error messages. */
export function waitText(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, seconds)} second${seconds === 1 ? "" : "s"}`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

export const keys = {
  signinEmail: (email: string) => `signin:email:${email}`,
  signinIp: (ip: string) => `signin:ip:${ip}`,
  signupIp: (ip: string) => `signup:ip:${ip}`,
  resetEmailMinute: (email: string) => `reset:email:1m:${email}`,
  resetEmailHour: (email: string) => `reset:email:1h:${email}`,
  resetIp: (ip: string) => `reset:ip:${ip}`,
  codeIp: (ip: string) => `code:ip:${ip}`,
};
