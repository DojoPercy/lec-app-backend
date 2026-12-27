// One-off (and safe to repeat): copy a feed's episodes into the database.
// The hourly job only looks at the newest 30, so run this once to bring in the
// whole back catalogue. Reads DATABASE_URL from .dev.vars (never printed).
//
//   npx tsx scripts/import-podcasts.ts [devotional|audio] [--limit N] [--dry-run]
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { createDb } from "../src/db";
import { FEEDS, isFeedSlug, parseFeed, saveEpisodes } from "../src/lib/podcast-feed";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const dry = args.includes("--dry-run");
const li = args.indexOf("--limit");
const limit = li >= 0 ? Number(args[li + 1]) : Infinity;
const wanted = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--limit");
const slugs = wanted.length ? wanted : Object.keys(FEEDS);

const url = fs.readFileSync(path.join(root, ".dev.vars"), "utf8").match(/^DATABASE_URL=(.*)$/m)?.[1]?.trim();
if (!url && !dry) throw new Error("DATABASE_URL not found in .dev.vars");
const db = url ? createDb(url) : null;

for (const slug of slugs) {
  if (!isFeedSlug(slug)) throw new Error(`Unknown feed "${slug}" (use devotional or audio)`);
  const feed = FEEDS[slug];
  const res = await fetch(feed.url, { headers: { "User-Agent": "WTGF-podcast-sync/1.0" } });
  if (!res.ok) throw new Error(`${slug}: HTTP ${res.status}`);
  const episodes = parseFeed(await res.text(), limit);
  console.log(`${slug}: ${episodes.length} episodes read, newest ${episodes[0]?.publishedAt}, oldest ${episodes.at(-1)?.publishedAt}`);
  if (dry || !db) continue;
  console.log(`${slug}: ${(await saveEpisodes(db, slug, episodes)).length} new episodes saved (no notifications sent)`);
}
