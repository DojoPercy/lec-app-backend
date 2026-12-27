import { Hono } from "hono";
import { desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { createDb } from "../db";
import { announcements } from "../db/schema";
import { authGuard } from "../middleware/auth";
import { adminGuard } from "../middleware/admin";
import type { JwtPayload } from "../lib/jwt";
import {
  PUBLIC_LIMIT,
  createAnnouncementSchema,
  dbTimeMs,
  liveNow,
  toAdmin,
  toDbTimestamp,
  toPublic,
  updateAnnouncementSchema,
} from "../lib/announcements";

type Env = {
  Bindings: {
    DATABASE_URL: string;
    JWT_SECRET: string;
  };
  Variables: {
    user: JwtPayload;
  };
};

const announcementsRouter = new Hono<Env>();

const NOT_FOUND = { error: "Announcement not found" };
const isUuid = (id: string) => z.string().uuid().safeParse(id).success;

async function readJson(c: { req: { json: () => Promise<unknown> } }): Promise<unknown | undefined> {
  try {
    return await c.req.json();
  } catch {
    return undefined;
  }
}

// GET /api/announcements - what the Home screen shows right now: switched on,
// already started, not yet ended. Newest first. Public, so it works before sign-in.
announcementsRouter.get("/", async (c) => {
  const db = createDb(c.env.DATABASE_URL);
  const rows = await db
    .select()
    .from(announcements)
    .where(liveNow())
    .orderBy(desc(announcements.startsAt), desc(announcements.createdAt))
    .limit(PUBLIC_LIMIT);
  return c.json(rows.map(toPublic), 200, {
    // New and ended announcements reach phones within about a minute.
    "Cache-Control": "public, max-age=60",
  });
});

// GET /api/announcements/:id/image - a photo stored with the announcement (see
// scripts/announce.ts attach-image). Public, because the Home screen shows it.
announcementsRouter.get("/:id/image", async (c) => {
  const id = c.req.param("id");
  if (!isUuid(id)) return c.json(NOT_FOUND, 404);
  const db = createDb(c.env.DATABASE_URL);
  const res = await db.execute<{ contentType: string; b64: string }>(
    sql`select "contentType", encode(data, 'base64') as b64 from announcement_images where "announcementId" = ${id}`
  );
  const row = res.rows[0];
  if (!row) return c.json(NOT_FOUND, 404);
  const bin = atob(row.b64.replace(/\s/g, ""));
  const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  return new Response(bytes, {
    headers: { "Content-Type": row.contentType, "Cache-Control": "public, max-age=86400" },
  });
});

// GET /api/announcements/all (admin) - every announcement with its status
// (live, scheduled, ended, off), newest first.
announcementsRouter.get("/all", authGuard, adminGuard, async (c) => {
  const db = createDb(c.env.DATABASE_URL);
  const rows = await db.select().from(announcements).orderBy(desc(announcements.createdAt)).limit(200);
  const now = Date.now();
  return c.json(rows.map((r) => toAdmin(r, now)));
});

// POST /api/announcements (admin) - post one. Live straight away unless
// startsAt is later; stays up until endsAt, or until it is ended or deleted.
announcementsRouter.post("/", authGuard, adminGuard, async (c) => {
  const parsed = createAnnouncementSchema.safeParse(await readJson(c));
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0].message }, 400);
  }
  const d = parsed.data;
  const db = createDb(c.env.DATABASE_URL);
  const [row] = await db
    .insert(announcements)
    .values({
      title: d.title,
      body: d.body ?? null,
      imageUrl: d.imageUrl ?? null,
      linkUrl: d.linkUrl ?? null,
      ...(d.startsAt ? { startsAt: toDbTimestamp(d.startsAt) } : {}),
      endsAt: d.endsAt ? toDbTimestamp(d.endsAt) : null,
      isActive: d.isActive ?? true,
      createdBy: c.get("user").sub,
    })
    .returning();
  return c.json(toAdmin(row, Date.now()), 201);
});

// PATCH /api/announcements/:id (admin) - change any field. null clears body,
// imageUrl, linkUrl or endsAt; isActive:false switches it off without deleting.
announcementsRouter.patch("/:id", authGuard, adminGuard, async (c) => {
  const id = c.req.param("id");
  if (!isUuid(id)) return c.json(NOT_FOUND, 404);

  const parsed = updateAnnouncementSchema.safeParse(await readJson(c));
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0].message }, 400);
  }
  const d = parsed.data;
  const db = createDb(c.env.DATABASE_URL);

  const [existing] = await db.select().from(announcements).where(eq(announcements.id, id)).limit(1);
  if (!existing) return c.json(NOT_FOUND, 404);

  const startsAt = d.startsAt ? toDbTimestamp(d.startsAt) : existing.startsAt;
  const endsAt = d.endsAt === undefined ? existing.endsAt : d.endsAt === null ? null : toDbTimestamp(d.endsAt);
  if (endsAt && dbTimeMs(endsAt) <= dbTimeMs(startsAt)) {
    return c.json({ error: "The end time must be after the start time" }, 400);
  }

  const [row] = await db
    .update(announcements)
    .set({
      ...(d.title !== undefined ? { title: d.title } : {}),
      ...(d.body !== undefined ? { body: d.body } : {}),
      ...(d.imageUrl !== undefined ? { imageUrl: d.imageUrl } : {}),
      ...(d.linkUrl !== undefined ? { linkUrl: d.linkUrl } : {}),
      ...(d.isActive !== undefined ? { isActive: d.isActive } : {}),
      startsAt,
      endsAt,
      updatedAt: sql`now()`,
    })
    .where(eq(announcements.id, id))
    .returning();
  return c.json(toAdmin(row, Date.now()));
});

// DELETE /api/announcements/:id (admin) - remove it for good.
announcementsRouter.delete("/:id", authGuard, adminGuard, async (c) => {
  const id = c.req.param("id");
  if (!isUuid(id)) return c.json(NOT_FOUND, 404);

  const db = createDb(c.env.DATABASE_URL);
  const removed = await db.delete(announcements).where(eq(announcements.id, id)).returning({ id: announcements.id });
  if (removed.length === 0) return c.json(NOT_FOUND, 404);
  return c.json({ deleted: true });
});

export default announcementsRouter;
