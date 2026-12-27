// Applies migration 0011 (announcements table) to the database in .dev.vars
// DATABASE_URL, in one transaction. Refuses to run if the table already exists.
//
//   node scripts/migrate-0011.mjs
//
// Apply it BEFORE deploying the worker that uses it.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { neon } from "@neondatabase/serverless";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const url = fs.readFileSync(path.join(root, ".dev.vars"), "utf8").match(/^DATABASE_URL=(.*)$/m)?.[1]?.trim();
if (!url) throw new Error("DATABASE_URL not found in .dev.vars");
const sql = neon(url);

const done = await sql`select 1 from information_schema.tables where table_name='announcements'`;
if (done.length) {
  console.log("ABORT: the announcements table already exists. Nothing changed.");
  process.exit(1);
}

const stmts = fs
  .readFileSync(path.join(root, "drizzle", "0011_announcements.sql"), "utf8")
  .split("--> statement-breakpoint")
  .map((s) => s.trim())
  .filter(Boolean);
console.log(`Applying ${stmts.length} statements in one transaction...`);
await sql.transaction(stmts.map((s) => sql.query(s)));

console.log("After:");
console.table(await sql`select column_name, data_type from information_schema.columns where table_name='announcements' order by ordinal_position`);
