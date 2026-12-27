import { sql } from "drizzle-orm";
import type { Db } from "../db";
import type { ExpoPushConfig } from "./expo-push";
import { notifyUsers, pushConfig, type NewNotification, type NotifyEnv } from "./notify";
import { podcastEpisodes } from "../db/schema";

export type FeedSlug = "audio" | "devotional";

export interface FeedInfo {
  slug: FeedSlug;
  title: string;
  description: string;
  url: string;
  imageUrl: string;
}

// The two public RSS feeds. The shows are described here, not read from the
// feed, so the app never depends on the feed host being up to draw its screens.
export const FEEDS: Record<FeedSlug, FeedInfo> = {
  devotional: {
    slug: "devotional",
    title: "5 Minutes with Pastor Oti",
    description: "A daily audio devotional.",
    url: "https://devotional.podcast.pastoroti.org",
    imageUrl: "https://pastoroti.org/audiodevotional/wp-content/uploads/sites/4/2017/03/5min_1400.jpg",
  },
  audio: {
    slug: "audio",
    title: "Bishop Isaac Oti-Boateng Audio Podcast",
    description: "Sermons and teachings.",
    url: "https://audio.podcast.pastoroti.org",
    imageUrl: "https://assets.pastoroti.org/audiopodcast/2026/09/Audio-Podcast-M.jpg",
  },
};

export const isFeedSlug = (v: string): v is FeedSlug => v === "audio" || v === "devotional";

export interface ParsedEpisode {
  guid: string;
  title: string;
  description: string | null;
  audioUrl: string;
  imageUrl: string | null;
  durationSec: number | null;
  sizeBytes: number | null;
  publishedAt: string; // ISO
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decode(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
}

/** Text of <tag>…</tag>, unwrapping CDATA and decoding entities. Null when absent or empty. */
function tag(xml: string, name: string): string | null {
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
  if (!m) return null;
  const cdata = m[1].match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
  const text = (cdata ? cdata[1] : decode(m[1])).trim();
  return text === "" ? null : text;
}

function attr(xml: string, name: string, attribute: string): string | null {
  const m = xml.match(new RegExp(`<${name}\\s[^>]*?${attribute}="([^"]*)"`, "i"));
  return m ? decode(m[1]) : null;
}

/** "1:39:30", "00:05:30", "05:30", "330" → seconds. "0:00" and junk → null. */
export function durationToSeconds(v: string | null): number | null {
  if (!v) return null;
  const parts = v.trim().split(":").map(Number);
  if (parts.length > 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  const sec = parts.reduce((total, n) => total * 60 + n, 0);
  return sec > 0 ? Math.round(sec) : null;
}

const stripHtml = (s: string) => decode(s.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();

/** One <item>…</item> block → an episode, or null when it has no usable audio. */
export function parseItem(item: string): ParsedEpisode | null {
  const audioUrl = attr(item, "enclosure", "url");
  const title = tag(item, "title");
  const published = tag(item, "pubDate");
  if (!audioUrl || !audioUrl.startsWith("https://") || !title || !published) return null;
  const time = Date.parse(published);
  if (!Number.isFinite(time)) return null;
  const size = Number(attr(item, "enclosure", "length"));
  const rawDescription = tag(item, "itunes:summary") ?? tag(item, "description");
  const description = rawDescription ? stripHtml(rawDescription).slice(0, 1500) : "";
  const image = attr(item, "itunes:image", "href");
  return {
    guid: (tag(item, "guid") ?? audioUrl).slice(0, 200),
    title: title.slice(0, 300),
    description: description || null,
    audioUrl: audioUrl.slice(0, 600),
    imageUrl: image && image.startsWith("https://") ? image.slice(0, 600) : null,
    durationSec: durationToSeconds(tag(item, "itunes:duration")),
    // Some items say length="1"; a real audio file is never that small.
    sizeBytes: Number.isFinite(size) && size > 10_000 && size < 2_000_000_000 ? size : null,
    publishedAt: new Date(time).toISOString(),
  };
}

/** Items in a feed, newest first (the order feeds are written in), at most `limit`. */
export function parseFeed(xml: string, limit = Infinity): ParsedEpisode[] {
  const out: ParsedEpisode[] = [];
  const re = /<item>([\s\S]*?)<\/item>/g;
  let m: RegExpExecArray | null;
  while (out.length < limit && (m = re.exec(xml))) {
    const ep = parseItem(m[1]);
    if (ep) out.push(ep);
  }
  return out;
}

/**
 * Reads a feed's first `limit` episodes. Feeds list newest first and are huge
 * (3 MB+), so the body is read only until that many items have arrived.
 */
export async function fetchFeedEpisodes(url: string, limit: number): Promise<ParsedEpisode[]> {
  const res = await fetch(url, { headers: { "User-Agent": "WTGF-podcast-sync/1.0" } });
  if (!res.ok || !res.body) throw new Error(`Feed answered HTTP ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let xml = "";
  let seen = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (value) xml += decoder.decode(value, { stream: !done });
    seen = (xml.match(/<\/item>/g) ?? []).length;
    if (done || seen >= limit) break;
  }
  await reader.cancel().catch(() => {});
  return parseFeed(xml, limit);
}

export interface SavedEpisode {
  id: string;
  feed: FeedSlug;
  title: string;
  publishedAt: string;
}

/** Adds episodes not stored yet and returns just those. Never edits or deletes existing ones. */
export async function saveEpisodes(db: Db, feed: FeedSlug, episodes: ParsedEpisode[]): Promise<SavedEpisode[]> {
  const added: SavedEpisode[] = [];
  for (let i = 0; i < episodes.length; i += 100) {
    const rows = await db
      .insert(podcastEpisodes)
      .values(episodes.slice(i, i + 100).map((e) => ({ ...e, feed })))
      .onConflictDoNothing({ target: [podcastEpisodes.feed, podcastEpisodes.guid] })
      .returning({ id: podcastEpisodes.id, title: podcastEpisodes.title, publishedAt: podcastEpisodes.publishedAt });
    added.push(...rows.map((r) => ({ ...r, feed })));
  }
  return added;
}

/** Phones older than this don't have the podcast screens, so they are never sent podcast pushes. */
export const PODCAST_MIN_APP_VERSION = "1.0.9";
/** Only episodes this fresh are announced, so a catch-up never sends a burst of old ones. */
const ANNOUNCE_WITHIN_MS = 36 * 60 * 60 * 1000;

export function versionAtLeast(version: string | null, min: string): boolean {
  if (!version) return false;
  const a = version.split(".").map(Number);
  const b = min.split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

/** Who gets a podcast push: signed-in phones on a new enough app, who haven't muted podcasts. */
export async function podcastAudience(db: Db): Promise<string[]> {
  const rows = await db.execute<{ userId: string; appVersion: string | null }>(sql`
    select t."userId", t."appVersion"
    from push_tokens t
    join users u on u.id = t."userId"
    where u."notifyPodcasts" = true
  `);
  return [...new Set(rows.rows.filter((r) => versionAtLeast(r.appVersion, PODCAST_MIN_APP_VERSION)).map((r) => r.userId))];
}

/** One push per brand-new episode to everyone in the audience. Once per person per episode. */
export async function announceEpisodes(db: Db, config: ExpoPushConfig, episodes: SavedEpisode[]): Promise<number> {
  const fresh = episodes.filter((e) => Date.now() - Date.parse(`${e.publishedAt.replace(" ", "T")}Z`) < ANNOUNCE_WITHIN_MS);
  if (fresh.length === 0) return 0;
  const audience = await podcastAudience(db);
  if (audience.length === 0) return 0;
  const items: NewNotification[] = fresh.flatMap((e) =>
    audience.map((userId) => ({
      userId,
      type: "podcast_episode" as const,
      title: e.feed === "devotional" ? "5 Minutes with Pastor Oti" : "New sermon",
      body: e.title.slice(0, 140),
      data: { url: "/(main)/podcasts", params: { feed: e.feed } },
      dedupeKey: `podcast:${e.id}`,
    }))
  );
  return notifyUsers(db, config, items);
}

/** The scheduled job: look at the newest episodes of both feeds, store new ones and announce them. */
export async function syncPodcasts(db: Db, env: NotifyEnv, limit = 30): Promise<Record<string, number | string>> {
  const result: Record<string, number | string> = {};
  const config = pushConfig(env);
  for (const feed of Object.values(FEEDS)) {
    try {
      const added = await saveEpisodes(db, feed.slug, await fetchFeedEpisodes(feed.url, limit));
      result[feed.slug] = added.length;
      if (added.length > 0) result[`${feed.slug}Pushed`] = await announceEpisodes(db, config, added);
    } catch (err) {
      console.error(`[podcasts] ${feed.slug} sync failed:`, err);
      result[feed.slug] = `error: ${String(err)}`;
    }
  }
  return result;
}

/** For tests and the import script: how many rows a feed has. */
export const countSql = (feed: FeedSlug) => sql`select count(*)::int as n from podcast_episodes where feed = ${feed}`;
