import { z } from "zod";
import { and, eq, gt, isNull, lte, or, sql } from "drizzle-orm";
import { announcements, type Announcement } from "../db/schema";

// How many announcements the Home screen is sent at once.
export const PUBLIC_LIMIT = 5;

// Whitespace never belongs in a link, and rejecting it also stops "/ (main)".
const noSpaces = (v: string) => !/\s/.test(v);

// An empty string means "none", so a form can clear the field. One failure
// message per field, so whoever posts is told exactly what to fix.
const optionalUrl = (accepts: (v: string) => boolean, message: string) =>
  z
    .string()
    .trim()
    .max(500, "Address must be 500 characters or fewer")
    .refine((v) => v === "" || (noSpaces(v) && accepts(v)), message)
    .transform((v) => (v === "" ? null : v));

// Where the banner may send someone: a screen inside the app ("/(main)/courses")
// or an https address. Anything else (http:, javascript:, //host) is refused.
const linkUrl = optionalUrl(
  (v) => (v.startsWith("/") && !v.startsWith("//")) || v.startsWith("https://"),
  'Link must be an app screen starting with "/" or an address starting with https://, with no spaces'
);

const imageUrl = optionalUrl(
  (v) => v.startsWith("https://"),
  "Image address must start with https:// and have no spaces"
);

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => (v === "" ? null : v));

const isoTime = z.iso.datetime({ offset: true, message: "Use a date and time like 2026-12-31T23:59:00Z" });

const fields = {
  title: z.string().trim().min(1, "Title is required").max(160, "Title must be 160 characters or fewer"),
  body: optionalText(2000),
  imageUrl,
  linkUrl,
  startsAt: isoTime,
  endsAt: isoTime,
  isActive: z.boolean(),
};

const END_AFTER_START = "The end time must be after the start time";

export const createAnnouncementSchema = z
  .object({
    title: fields.title,
    body: fields.body.nullish(),
    imageUrl: fields.imageUrl.nullish(),
    linkUrl: fields.linkUrl.nullish(),
    startsAt: fields.startsAt.optional(),
    endsAt: fields.endsAt.nullish(),
    isActive: fields.isActive.optional(),
  })
  .refine(
    (d) => !d.endsAt || Date.parse(d.endsAt) > (d.startsAt ? Date.parse(d.startsAt) : Date.now()),
    END_AFTER_START
  );

// Every field optional; null clears body, imageUrl, linkUrl and endsAt. The
// end-after-start rule is checked by the route against the stored row.
export const updateAnnouncementSchema = z
  .object({
    title: fields.title.optional(),
    body: fields.body.nullish(),
    imageUrl: fields.imageUrl.nullish(),
    linkUrl: fields.linkUrl.nullish(),
    startsAt: fields.startsAt.optional(),
    endsAt: fields.endsAt.nullish(),
    isActive: fields.isActive.optional(),
  })
  .refine((d) => Object.values(d).some((v) => v !== undefined), "Nothing to update");

export type CreateAnnouncement = z.infer<typeof createAnnouncementSchema>;
export type UpdateAnnouncement = z.infer<typeof updateAnnouncementSchema>;

/** Live right now: switched on, already started and not yet ended. */
export function liveNow() {
  return and(
    eq(announcements.isActive, true),
    lte(announcements.startsAt, sql`now()`),
    or(isNull(announcements.endsAt), gt(announcements.endsAt, sql`now()`))
  );
}

/** A time to store. Times are kept as UTC (which is also Ghana time). */
export function toDbTimestamp(iso: string): string {
  return new Date(iso).toISOString();
}

/** Milliseconds for a timestamp as the database returns it ("2026-12-31 18:00:00"). */
export function dbTimeMs(ts: string): number {
  const s = ts.includes("T") ? ts : ts.replace(" ", "T");
  return Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(s) ? s : `${s}Z`);
}

const iso = (ts: string) => new Date(dbTimeMs(ts)).toISOString();

export type AnnouncementStatus = "live" | "scheduled" | "ended" | "off";

export function statusOf(a: Announcement, now: number): AnnouncementStatus {
  if (!a.isActive) return "off";
  if (dbTimeMs(a.startsAt) > now) return "scheduled";
  if (a.endsAt && dbTimeMs(a.endsAt) <= now) return "ended";
  return "live";
}

/** What the app is sent: only what it shows. */
export function toPublic(a: Announcement) {
  return {
    id: a.id,
    title: a.title,
    body: a.body,
    imageUrl: a.imageUrl,
    linkUrl: a.linkUrl,
    startsAt: iso(a.startsAt),
    endsAt: a.endsAt ? iso(a.endsAt) : null,
  };
}

/** What an admin is sent: the public fields plus status and bookkeeping. */
export function toAdmin(a: Announcement, now: number) {
  return {
    ...toPublic(a),
    isActive: a.isActive,
    status: statusOf(a, now),
    createdBy: a.createdBy,
    createdAt: iso(a.createdAt),
    updatedAt: iso(a.updatedAt),
  };
}
