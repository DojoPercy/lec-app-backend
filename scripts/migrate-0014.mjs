// Applies migration 0014 (push_tokens.appVersion + users.notifyPodcasts) to the
// database in .dev.vars DATABASE_URL, in one transaction. Refuses to run if it
// is already there.
//
//   node scripts/migrate-0014.mjs
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { neon } from "@neondatabase/serverless";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const url = fs.readFileSync(path.join(root, ".dev.vars"), "utf8").match(/^DATABASE_URL=(.*)$/m)?.[1]?.trim();
if (!url) throw new Error("DATABASE_URL not found in .dev.vars");
const sql = neon(url);

const done = await sql`select 1 from information_schema.columns
  where (table_name='push_tokens' and column_name='appVersion') or (table_name='users' and column_name='notifyPodcasts')`;
if (done.length) {
  console.log("ABORT: migration 0014 is already (partly) applied. Nothing changed.");
  process.exit(1);
}

const stmts = fs
  .readFileSync(path.join(root, "drizzle", "0014_push_podcasts_and_app_version.sql"), "utf8")
  .split("--> statement-breakpoint")
  .map((s) => s.trim())
  .filter(Boolean);
console.log(`Applying ${stmts.length} statements in one transaction...`);
await sql.transaction(stmts.map((s) => sql.query(s)));

console.log("After:");
console.table(await sql`select table_name, column_name, data_type from information_schema.columns
  where (table_name='push_tokens' and column_name='appVersion') or (table_name='users' and column_name='notifyPodcasts')`);
