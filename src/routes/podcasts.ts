import { Hono } from "hono";
import { and, desc, eq, ilike, lt, sql } from "drizzle-orm";
import { createDb } from "../db";
import { podcastEpisodes } from "../db/schema";
import { FEEDS, isFeedSlug } from "../lib/podcast-feed";

type Env = { Bindings: { DATABASE_URL: string } };

const podcastsRouter = new Hono<Env>();

const CACHE = { "Cache-Control": "public, max-age=300" };
const PAGE_DEFAULT = 30;
const PAGE_MAX = 60;

const iso = (ts: string) => new Date(ts.includes("T") ? ts : `${ts.replace(" ", "T")}Z`).toISOString();

// GET /api/podcasts - the two shows with how many episodes each has and when
// the newest came out. Public.
podcastsRouter.get("/", async (c) => {
  const db = createDb(c.env.DATABASE_URL);
  const rows = await db
    .select({
      feed: podcastEpisodes.feed,
      count: sql<number>`count(*)::int`,
      latest: sql<string | null>`max(${podcastEpisodes.publishedAt})`,
    })
    .from(podcastEpisodes)
    .where(eq(podcastEpisodes.isHidden, false))
    .groupBy(podcastEpisodes.feed);
  const stats = new Map(rows.map((r) => [r.feed, r]));
  return c.json(
    Object.values(FEEDS).map((f) => ({
      feed: f.slug,
      title: f.title,
      description: f.description,
      imageUrl: f.imageUrl,
      episodeCount: stats.get(f.slug)?.count ?? 0,
      latestAt: stats.get(f.slug)?.latest ? iso(stats.get(f.slug)!.latest!) : null,
    })),
    200,
    CACHE
  );
});

// GET /api/podcasts/:feed/episodes?limit=30&before=<ISO time>&q=<words>
// Newest first. Pass the last page's `nextBefore` as `before` for the next page.
podcastsRouter.get("/:feed/episodes", async (c) => {
  const feed = c.req.param("feed");
  if (!isFeedSlug(feed)) return c.json({ error: "Podcast not found" }, 404);

  const limit = Math.min(Math.max(Number(c.req.query("limit")) || PAGE_DEFAULT, 1), PAGE_MAX);
  const before = c.req.query("before");
  if (before && !Number.isFinite(Date.parse(before))) return c.json({ error: "before must be a date and time" }, 400);
  // Words typed into search: % and _ are plain characters here, not wildcards.
  const q = (c.req.query("q") ?? "").trim().slice(0, 80).replace(/[\\%_]/g, (ch) => `\\${ch}`);

  const db = createDb(c.env.DATABASE_URL);
  const rows = await db
    .select()
    .from(podcastEpisodes)
    .where(
      and(
        eq(podcastEpisodes.feed, feed),
        eq(podcastEpisodes.isHidden, false),
        before ? lt(podcastEpisodes.publishedAt, new Date(before).toISOString()) : undefined,
        q ? ilike(podcastEpisodes.title, `%${q}%`) : undefined
      )
    )
    .orderBy(desc(podcastEpisodes.publishedAt), desc(podcastEpisodes.id))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  return c.json(
    {
      episodes: page.map((e) => ({
        id: e.id,
        feed: e.feed,
        title: e.title,
        description: e.description,
        audioUrl: e.audioUrl,
        imageUrl: e.imageUrl,
        durationSec: e.durationSec,
        sizeBytes: e.sizeBytes,
        publishedAt: iso(e.publishedAt),
      })),
      nextBefore: rows.length > limit ? iso(page[page.length - 1].publishedAt) : null,
    },
    200,
    CACHE
  );
});

export default podcastsRouter;
