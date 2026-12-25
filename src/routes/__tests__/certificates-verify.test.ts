import { describe, it, expect, beforeAll, vi } from "vitest";
import fs from "fs";
import path from "path";
import { Hono } from "hono";
import type { PGlite } from "@electric-sql/pglite";

// The public page the QR code on a PDF certificate opens, run against an
// in-memory Postgres (PGlite) built from the real migrations.
const pg = vi.hoisted(() => ({ db: null as unknown, client: null as unknown }));

vi.mock("../../db", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  const schema = await import("../../db/schema");
  const relations = await import("../../db/relations");
  const client = new PGlite();
  pg.client = client;
  pg.db = drizzle(client, { schema: { ...schema, ...relations } });
  return { createDb: () => pg.db };
});

import certificatesRouter from "../certificates";
import { createDb } from "../../db";
import { certificates, courses, examAttempts, exams, users } from "../../db/schema";

const app = new Hono().route("/api/certificates", certificatesRouter);
const get = (url: string) => app.request(url, {}, { DATABASE_URL: "", JWT_SECRET: "test-secret" });
const db = () => createDb("") as unknown as ReturnType<typeof createDb>;

let counter = 0;
async function issue(
  over: {
    firstName?: string | null;
    lastName?: string | null;
    examTitle?: string;
    course?: string | null;
    number?: string;
    issuedAt?: string;
    score?: number;
    passingScore?: number;
  } = {}
) {
  counter++;
  const [user] = await db()
    .insert(users)
    .values({
      email: `holder${counter}@private-mail.example`,
      password: "x",
      firstName: over.firstName === undefined ? "Ama" : over.firstName,
      lastName: over.lastName === undefined ? "Mensah" : over.lastName,
    })
    .returning();
  let courseId: string | undefined;
  if (over.course !== null) {
    const [course] = await db()
      .insert(courses)
      .values({ title: over.course ?? "Foundations of Faith" })
      .returning();
    courseId = course.id;
  }
  const [exam] = await db()
    .insert(exams)
    .values({
      title: over.examTitle ?? "Foundations Final Exam",
      courseId,
      passingScore: over.passingScore ?? 50,
      isPublished: true,
    })
    .returning();
  const [attempt] = await db()
    .insert(examAttempts)
    .values({
      userId: user.id,
      examId: exam.id,
      score: over.score ?? 92,
      passed: true,
      answers: [],
      startedAt: "2026-10-23 12:00:00",
      completedAt: "2026-10-23 12:30:00",
    })
    .returning();
  const number = over.number ?? `LEC-2026-TEST${String(counter).padStart(4, "0")}`;
  await db()
    .insert(certificates)
    .values({
      userId: user.id,
      examId: exam.id,
      attemptId: attempt.id,
      certificateNumber: number,
      score: over.score ?? 92,
      issuedAt: over.issuedAt ?? "2026-10-23 12:57:08.123456",
    });
  return { number, email: user.email };
}

beforeAll(async () => {
  const client = pg.client as PGlite;
  const dir = path.resolve(__dirname, "../../../drizzle");
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    for (const stmt of fs.readFileSync(path.join(dir, file), "utf8").split("--> statement-breakpoint")) {
      if (stmt.trim()) await client.exec(stmt);
    }
  }
});

describe("GET /api/certificates/verify/:number", () => {
  it("shows what is on the certificate to anyone, without signing in, and never the email address", async () => {
    const { number, email } = await issue({ passingScore: 60 });
    const res = await get(`/api/certificates/verify/${number}`);
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(html).toContain("Verified certificate");
    expect(html).toContain("Ama Mensah");
    expect(html).toContain("Foundations Final Exam");
    expect(html).toContain("Foundations of Faith");
    expect(html).toContain("92% (pass mark 60%)");
    expect(html).toContain("23 October 2026");
    expect(html).toContain(number);
    expect(html).not.toContain(email);
    expect(html).not.toContain("private-mail.example");
  });

  it("finds the number whatever its case and spacing", async () => {
    const { number } = await issue();
    const res = await get(`/api/certificates/verify/%20${number.toLowerCase()}%20`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(number);
  });

  it("keeps the issue date on the day it was issued in UTC, as the database stores it", async () => {
    const late = await issue({ issuedAt: "2026-12-31 23:59:59" });
    const early = await issue({ issuedAt: "2027-01-01 00:00:01.5" });
    expect(await (await get(`/api/certificates/verify/${late.number}`)).text()).toContain("31 December 2026");
    expect(await (await get(`/api/certificates/verify/${early.number}`)).text()).toContain("1 January 2027");
  });

  it("says Not verified, with a 404, for a number nobody holds", async () => {
    const res = await get("/api/certificates/verify/LEC-2026-NOSUCHNO");
    const html = await res.text();
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(html).toContain("Not verified");
    expect(html).not.toContain("Verified certificate");
    expect(html).toContain("LEC-2026-NOSUCHNO");
  });

  it("cannot be made to run markup typed into the address", async () => {
    const res = await get(`/api/certificates/verify/${encodeURIComponent("<img src=x onerror=alert(1)>")}`);
    const html = await res.text();
    expect(res.status).toBe(404);
    // The route upper-cases the number before showing it, so match any case.
    expect(html.toLowerCase()).not.toContain("<img");
    expect(html.toLowerCase()).toContain("&lt;img");
  });

  it("cannot be made to run markup stored in a name or title", async () => {
    const { number } = await issue({
      firstName: `<script>alert("a")</script>`,
      lastName: "O'Brien & Sons",
      examTitle: "<b>Exam</b>",
      course: `"><svg onload=alert(1)>`,
    });
    const html = await (await get(`/api/certificates/verify/${number}`)).text();
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<svg");
    expect(html).not.toContain("<b>Exam");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&amp; Sons");
  });

  it("calls a holder with no name 'Certificate holder' and leaves out the course when there is none", async () => {
    const { number } = await issue({ firstName: null, lastName: null, course: null });
    const html = await (await get(`/api/certificates/verify/${number}`)).text();
    expect(html).toContain("Certificate holder");
    expect(html).not.toContain("<dt>Course</dt>");
  });

  it("does not open up the signed-in certificate routes", async () => {
    expect((await get("/api/certificates")).status).toBe(401);
    const { number } = await issue();
    expect((await get(`/api/certificates/${number}`)).status).toBe(401);
  });
});
