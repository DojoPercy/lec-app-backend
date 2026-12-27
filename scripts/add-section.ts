// Add a lesson (video) to a course, and optionally tell everyone enrolled.
// Reads DATABASE_URL (and EXPO_ACCESS_TOKEN if present) from .dev.vars, never printed.
//
//   npx tsx scripts/add-section.ts --course <course-id> --title "Commitments" \
//        --url https://pub-....r2.dev/wtgf_class_6_commitments/wtgf_class_6_commitments.m3u8 \
//        [--order 6] [--notify] [--dry-run]
//
// --order puts the lesson at that position and moves the ones at or after it
// down by one. Without it, the lesson goes last.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { neon } from "@neondatabase/serverless";
import { createDb } from "../src/db";
import { notifyNewLesson, pushConfig } from "../src/lib/notify";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const vars = fs.readFileSync(path.join(root, ".dev.vars"), "utf8");
const get = (k: string) => vars.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1]?.trim();
const url = get("DATABASE_URL");
if (!url) throw new Error("DATABASE_URL not found in .dev.vars");

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(`--${n}`);
const opt = (n: string) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const courseId = opt("course");
const title = opt("title")?.trim();
const videoUrl = opt("url")?.trim();
const fail = (m: string): never => {
  console.error(m);
  process.exit(1);
};
if (!courseId || !/^[0-9a-f-]{36}$/i.test(courseId)) fail("--course <course id> is required");
if (!title || title.length > 255) fail('--title "Lesson title" is required (255 characters at most)');
if (!videoUrl || !videoUrl.startsWith("https://") || !videoUrl.split("?")[0].endsWith(".m3u8") || /\s/.test(videoUrl))
  fail("--url must be an https:// address ending in .m3u8, with no spaces");

const sql = neon(url!);
const [course] = (await sql.query(`select id, title from courses where id = $1`, [courseId])) as { id: string; title: string }[];
if (!course) fail("No course has that id");

// The video must really be there before students see a lesson that can't play.
const head = await fetch(videoUrl!, { headers: { Range: "bytes=0-199" } });
const first = head.ok ? await head.text() : "";
if (!head.ok || !first.startsWith("#EXTM3U")) fail(`The video address didn't answer with a playlist (HTTP ${head.status}). Check the upload.`);

const [{ max, dup }] = (await sql.query(
  `select coalesce(max("sortOrder"), 0)::int as max, count(*) filter (where lower(title) = lower($2))::int as dup from sections where "courseId" = $1`,
  [courseId, title]
)) as { max: number; dup: number }[];
if (dup > 0) fail(`The course already has a lesson called "${title}".`);

const order = opt("order") ? Number(opt("order")) : max + 1;
if (!Number.isInteger(order) || order < 1 || order > max + 1) fail(`--order must be a whole number from 1 to ${max + 1}`);

console.log(`Course: ${course.title}\nNew lesson: "${title}" at position ${order} of ${max + 1}\nVideo: playlist found`);
if (flag("dry-run")) process.exit(0);

const [row] = (
  await sql.transaction([
    sql.query(`update sections set "sortOrder" = "sortOrder" + 1 where "courseId" = $1 and "sortOrder" >= $2`, [courseId, order]),
    sql.query(`insert into sections ("courseId", title, "videoUrl", "sortOrder") values ($1,$2,$3,$4) returning id`, [courseId, title, videoUrl, order]),
  ])
)[1] as { id: string }[];
console.log(`Added lesson ${row.id}`);

if (flag("notify")) {
  const sent = await notifyNewLesson(createDb(url!), pushConfig({ EXPO_ACCESS_TOKEN: get("EXPO_ACCESS_TOKEN") }), {
    courseId: courseId!,
    courseTitle: course.title,
    sectionId: row.id,
    lessonTitle: title!,
  });
  console.log(`Told ${sent} enrolled student${sent === 1 ? "" : "s"} (inbox + push where they have it).`);
}
