import { describe, it, expect, beforeAll, vi } from "vitest";
import fs from "fs";
import path from "path";
import type { PGlite } from "@electric-sql/pglite";

// The nudge cap and the podcast audience, against an in-memory Postgres built
// from the real migrations. No push is ever sent (users have no tokens).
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

import { createDb } from "../../db";
import { notifications, pushTokens, users } from "../../db/schema";
import { notifyUsers, type NewNotification } from "../notify";
import { podcastAudience, versionAtLeast } from "../podcast-feed";

const db = () => createDb("") as unknown as ReturnType<typeof createDb>;
const config = { baseUrl: "http://localhost:1" };

beforeAll(async () => {
  const dir = path.join(__dirname, "../../../drizzle");
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    for (const stmt of fs.readFileSync(path.join(dir, f), "utf8").split("--> statement-breakpoint")) {
      if (stmt.trim()) await (pg.client as PGlite).exec(stmt);
    }
  }
});

let n = 0;
async function user(over: { podcasts?: boolean; reminders?: boolean } = {}) {
  n++;
  const [u] = await db()
    .insert(users)
    .values({ email: `u${n}@t.example`, password: "x", notifyPodcasts: over.podcasts ?? true, notifyReminders: over.reminders ?? true })
    .returning();
  return u.id;
}
const nudge = (userId: string, type: NewNotification["type"], key: string): NewNotification => ({
  userId, type, title: "t", body: "b", dedupeKey: key,
});
const countFor = async (userId: string) =>
  (await db().select().from(notifications)).filter((r) => r.userId === userId).map((r) => r.type);

describe("nudge cap", () => {
  it("sends only the most useful nudge when several are due", async () => {
    const u = await user();
    await notifyUsers(db(), config, [
      nudge(u, "reminder_continue_course", "a1"),
      nudge(u, "reminder_exam_ready", "a2"),
      nudge(u, "reminder_start_course", "a3"),
    ]);
    expect(await countFor(u)).toEqual(["reminder_exam_ready"]);
  });

  it("allows one a day and stops after three in a week", async () => {
    const u = await user();
    await notifyUsers(db(), config, [nudge(u, "reminder_start_course", "b1")]);
    await notifyUsers(db(), config, [nudge(u, "reminder_continue_course", "b2")]);
    expect(await countFor(u)).toHaveLength(1); // second one same day: held back

    // Pretend those were sent on earlier days, then fill the week.
    await (pg.client as PGlite).exec(`update notifications set "createdAt" = now() - interval '2 days' where "userId" = '${u}'`);
    await notifyUsers(db(), config, [nudge(u, "reminder_continue_course", "b3")]);
    await (pg.client as PGlite).exec(`update notifications set "createdAt" = now() - interval '3 days' where "userId" = '${u}' and "dedupeKey" = 'b3'`);
    await notifyUsers(db(), config, [nudge(u, "reminder_exam_ready", "b4")]);
    expect(await countFor(u)).toHaveLength(3);
    await (pg.client as PGlite).exec(`update notifications set "createdAt" = now() - interval '4 days' where "userId" = '${u}' and "dedupeKey" = 'b4'`);
    await notifyUsers(db(), config, [nudge(u, "reminder_start_course", "b5")]);
    expect(await countFor(u)).toHaveLength(3); // weekly cap
  });

  it("never caps events, and honours the reminders switch", async () => {
    const u = await user();
    await notifyUsers(db(), config, [
      nudge(u, "reminder_start_course", "c1"),
      nudge(u, "course_new_lesson", "c2"),
      nudge(u, "certificate_earned", "c3"),
    ]);
    expect((await countFor(u)).sort()).toEqual(["certificate_earned", "course_new_lesson", "reminder_start_course"]);

    const off = await user({ reminders: false });
    await notifyUsers(db(), config, [nudge(off, "reminder_start_course", "d1"), nudge(off, "course_new_lesson", "d2")]);
    expect(await countFor(off)).toEqual([]);
  });
});

describe("podcast audience", () => {
  it("only phones on 1.0.9 or later, and not people who muted podcasts", async () => {
    const newPhone = await user();
    const oldPhone = await user();
    const noVersion = await user();
    const muted = await user({ podcasts: false });
    await db().insert(pushTokens).values([
      { userId: newPhone, token: "ExponentPushToken[new]", appVersion: "1.0.9" },
      { userId: oldPhone, token: "ExponentPushToken[old]", appVersion: "1.0.8" },
      { userId: noVersion, token: "ExponentPushToken[none]" },
      { userId: muted, token: "ExponentPushToken[muted]", appVersion: "1.1.0" },
    ]);
    const audience = await podcastAudience(db());
    expect(audience).toContain(newPhone);
    expect(audience).not.toContain(oldPhone);
    expect(audience).not.toContain(noVersion);
    expect(audience).not.toContain(muted);
  });

  it("compares versions by number, not text", () => {
    expect(versionAtLeast("1.0.10", "1.0.9")).toBe(true);
    expect(versionAtLeast("1.0.8", "1.0.9")).toBe(false);
    expect(versionAtLeast("2.0", "1.0.9")).toBe(true);
    expect(versionAtLeast(null, "1.0.9")).toBe(false);
  });
});
