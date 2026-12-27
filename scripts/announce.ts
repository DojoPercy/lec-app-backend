// Post, list and end Home-screen announcements straight in the database.
// Reads DATABASE_URL from .dev.vars (never printed).
//
//   npx tsx scripts/announce.ts list
//   npx tsx scripts/announce.ts add "Title" [--body "..."] [--image https://...] [--link /(main)/courses]
//                                [--from 2027-01-01] [--until 2027-01-11 | --days 14] [--dry-run]
//   npx tsx scripts/announce.ts attach-image <id-prefix> <photo.jpg>   # store the photo and show it
//   npx tsx scripts/announce.ts end <id-prefix>      # switch off, keep the record
//   npx tsx scripts/announce.ts remove <id-prefix>   # delete
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { neon } from "@neondatabase/serverless";
import { createAnnouncementSchema, dbTimeMs } from "../src/lib/announcements";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const url = fs.readFileSync(path.join(root, ".dev.vars"), "utf8").match(/^DATABASE_URL=(.*)$/m)?.[1]?.trim();
if (!url) throw new Error("DATABASE_URL not found in .dev.vars");
const sql = neon(url);

const [cmd, ...rest] = process.argv.slice(2);
const flags: Record<string, string | true> = {};
const pos: string[] = [];
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith("--")) {
    const k = rest[i].slice(2);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith("--")) flags[k] = true;
    else { flags[k] = next; i++; }
  } else pos.push(rest[i]);
}

const dateOnly = /^\d{4}-\d{2}-\d{2}$/;
const asTime = (v: string, end: boolean) => (dateOnly.test(v) ? `${v}T${end ? "23:59:59" : "00:00:00"}Z` : v);

async function find(prefix: string) {
  const rows = await sql.query(`select id, title from announcements where id::text like $1`, [`${prefix}%`]);
  if (rows.length !== 1) throw new Error(`${rows.length} announcements match "${prefix}"`);
  return rows[0] as { id: string; title: string };
}

if (cmd === "list") {
  type Row = { id: string; title: string; isActive: boolean; startsAt: string; endsAt: string | null };
  const rows = (await sql`select id, title, "isActive", "startsAt", "endsAt" from announcements order by "createdAt" desc limit 50`) as Row[];
  const now = Date.now();
  console.table(rows.map((r) => ({
    id: r.id.slice(0, 8), title: r.title,
    status: !r.isActive ? "off" : dbTimeMs(r.startsAt) > now ? "scheduled" : r.endsAt && dbTimeMs(r.endsAt) <= now ? "ended" : "live",
    from: r.startsAt, until: r.endsAt,
  })));
} else if (cmd === "add") {
  const title = pos[0];
  const until = flags.until ? asTime(String(flags.until), true)
    : new Date(Date.now() + Number(flags.days ?? 14) * 86400000).toISOString();
  const parsed = createAnnouncementSchema.safeParse({
    title,
    body: flags.body === true ? undefined : flags.body,
    imageUrl: flags.image === true ? undefined : flags.image,
    linkUrl: flags.link === true ? undefined : flags.link,
    startsAt: flags.from ? asTime(String(flags.from), false) : undefined,
    endsAt: until,
  });
  if (!parsed.success) {
    console.error(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("\n"));
    process.exit(1);
  }
  const d = parsed.data;
  console.log("Will post:", JSON.stringify(d, null, 2));
  if (flags["dry-run"]) process.exit(0);
  const rows = await sql.query(
    `insert into announcements (title, body, "imageUrl", "linkUrl", "startsAt", "endsAt")
     values ($1,$2,$3,$4, coalesce($5::timestamp, now()), $6::timestamp) returning id`,
    [d.title, d.body ?? null, d.imageUrl ?? null, d.linkUrl ?? null,
     d.startsAt ? new Date(d.startsAt).toISOString() : null, new Date(d.endsAt!).toISOString()]
  );
  console.log("Posted:", (rows[0] as { id: string }).id);
} else if (cmd === "attach-image") {
  const a = await find(pos[0]);
  const file = pos[1];
  const bytes = fs.readFileSync(file);
  const type = bytes[0] === 0xff ? "image/jpeg" : bytes[0] === 0x89 ? "image/png" : null;
  if (!type) throw new Error("Use a JPEG or PNG photo");
  if (bytes.length > 1_000_000) throw new Error("Photo is over 1 MB; shrink it first");
  await sql.query(
    `insert into announcement_images ("announcementId", "contentType", data) values ($1,$2, decode($3,'base64'))
     on conflict ("announcementId") do update set "contentType"=excluded."contentType", data=excluded.data`,
    [a.id, type, bytes.toString("base64")]
  );
  const address = `https://lec-app-backend.makutu369.workers.dev/api/announcements/${a.id}/image`;
  await sql.query(`update announcements set "imageUrl"=$1, "updatedAt"=now() where id=$2`, [address, a.id]);
  console.log(`Photo attached to: ${a.title} (${Math.round(bytes.length / 1024)} KB)`);
} else if (cmd === "end") {
  const a = await find(pos[0]);
  await sql.query(`update announcements set "isActive"=false, "updatedAt"=now() where id=$1`, [a.id]);
  console.log(`Switched off: ${a.title}`);
} else if (cmd === "remove") {
  const a = await find(pos[0]);
  await sql.query(`delete from announcements where id=$1`, [a.id]);
  console.log(`Deleted: ${a.title}`);
} else {
  console.log("Commands: list | add \"Title\" [--body --image --link --from --until --days --dry-run] | end <id> | remove <id>");
}
