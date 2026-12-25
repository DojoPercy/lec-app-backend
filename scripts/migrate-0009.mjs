// Applies migration 0009 (auth hardening: hashed reset codes with attempt
// counts, auth_throttle table) to the database in .dev.vars DATABASE_URL, in
// one transaction. Refuses to run if it's already there.
//
//   node scripts/migrate-0009.mjs
//
// Apply it BEFORE deploying the worker that uses it: the new code reads
// password_resets.attempts and auth_throttle.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { neon } from "@neondatabase/serverless";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const url = fs.readFileSync(path.join(root, ".dev.vars"), "utf8").match(/^DATABASE_URL=(.*)$/m)?.[1]?.trim();
if (!url) throw new Error("DATABASE_URL not found in .dev.vars");
const sql = neon(url);

const done = await sql`select 1 from information_schema.tables where table_schema='public' and table_name='auth_throttle'
  union all
  select 1 from information_schema.columns where table_name='password_resets' and column_name='attempts'`;
if (done.length) {
  console.log("ABORT: migration 0009 is already (partly) applied. Nothing changed.");
  process.exit(1);
}

const stmts = fs
  .readFileSync(path.join(root, "drizzle", "0009_auth_hardening.sql"), "utf8")
  .split("--> statement-breakpoint")
  .map((s) => s.trim())
  .filter(Boolean);
console.log(`Applying ${stmts.length} statements in one transaction...`);
await sql.transaction(stmts.map((s) => sql.query(s)));

console.log("After:");
console.table(await sql`select column_name, data_type, character_maximum_length
  from information_schema.columns where table_name='password_resets' order by ordinal_position`);
console.table(await sql`select count(*)::int auth_throttle_rows from auth_throttle`);
