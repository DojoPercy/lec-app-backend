// Send ONE test push to ONE account, to prove notifications reach a phone.
// Run it for your own account after signing in on the phone:
//
//   npx tsx scripts/push-test.ts you@example.com
//
// Reads DATABASE_URL (and EXPO_ACCESS_TOKEN if present) from .dev.vars, never printed.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { neon } from "@neondatabase/serverless";
import { createDb } from "../src/db";
import { notifyUsers, pushConfig } from "../src/lib/notify";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const vars = fs.readFileSync(path.join(root, ".dev.vars"), "utf8");
const get = (k: string) => vars.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1]?.trim();
const url = get("DATABASE_URL");
const email = process.argv[2]?.trim().toLowerCase();
if (!url || !email) throw new Error("Usage: npx tsx scripts/push-test.ts <email>");

const sql = neon(url);
const [user] = (await sql.query(`select id from users where lower(email) = $1`, [email])) as { id: string }[];
if (!user) throw new Error("No account has that email");
const tokens = (await sql.query(`select "appVersion", "lastSeenAt" from push_tokens where "userId" = $1`, [user.id])) as { appVersion: string | null; lastSeenAt: string }[];
console.log(`This account has ${tokens.length} registered phone${tokens.length === 1 ? "" : "s"}:`, tokens.map((t) => `v${t.appVersion ?? "?"}`).join(", ") || "none");
if (tokens.length === 0) throw new Error("No phone is registered. Sign in on the phone and allow notifications first.");

const sent = await notifyUsers(createDb(url), pushConfig({ EXPO_ACCESS_TOKEN: get("EXPO_ACCESS_TOKEN") }), [
  {
    userId: user.id,
    type: "announcement",
    title: "Test notification",
    body: "If you can read this on your phone's lock screen, push notifications work.",
    data: { url: "/(main)/podcasts" },
    dedupeKey: `push-test:${Date.now()}`,
  },
]);
console.log(sent ? "Sent. Check the phone (lock the screen first)." : "Nothing was created.");
