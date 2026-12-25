import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import fs from "fs";
import path from "path";
import { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import { exportPKCS8, generateKeyPair, jwtVerify, importSPKI, exportSPKI } from "jose";

// Google Play purchase verification against an in-memory Postgres (PGlite)
// and a fake Google: OAuth token endpoint + androidpublisher purchases API.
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

import examsRouter from "../exams";
import { createDb } from "../../db";
import { examEnrollments, exams, payments, users } from "../../db/schema";
import { signToken } from "../../lib/jwt";
import { processGooglePlayRefunds, retryUnfinalizedGooglePlay } from "../../lib/exam-payment";
import { googlePlayConfig, resetGooglePlayTokenCache } from "../../lib/google-play";
import type { PGlite } from "@electric-sql/pglite";

const JWT_SECRET = "test-secret";
const API = "https://play.test/androidpublisher/v3";
const TOKEN_URL = "https://oauth.test/token";
const PKG = "com.wtgf.app";

let env: Record<string, string | undefined> = {};
const db = () => createDb("") as unknown as ReturnType<typeof createDb>;

// ── Fake Google ───────────────────────────────────────────────────────────

type FakePurchase = {
  productId: string;
  purchaseState: number;
  consumptionState?: number;
  purchaseType?: number;
  orderId?: string;
  obfuscatedExternalAccountId?: string;
  obfuscatedExternalProfileId?: string;
};
let purchases: Record<string, FakePurchase> = {};
let voided: { purchaseToken: string; orderId?: string }[] = [];
let consumeCalls: string[] = [];
let googleStatus: number | null = null;
let consumeStatus = 200;
let publicKeyPem = "";
let serviceAccount = "";

async function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  if (url.href === TOKEN_URL) {
    const form = new URLSearchParams(String(init?.body));
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    // The assertion must be signed by the service account's key.
    const { payload } = await jwtVerify(form.get("assertion")!, await importSPKI(publicKeyPem, "RS256"), {
      audience: TOKEN_URL,
      issuer: "play-verifier@test.iam.gserviceaccount.com",
    });
    expect(payload.scope).toBe("https://www.googleapis.com/auth/androidpublisher");
    return json({ access_token: "ya29.test", expires_in: 3600 });
  }

  if (url.href.startsWith(API)) {
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer ya29.test");
    const rest = url.pathname.replace("/androidpublisher/v3", "");
    expect(rest.startsWith(`/applications/${PKG}/`)).toBe(true);

    const voidedMatch = rest.endsWith("/purchases/voidedpurchases");
    if (voidedMatch) return json({ voidedPurchases: voided });

    const m = rest.match(/\/purchases\/products\/([^/]+)\/tokens\/([^/:]+)(:consume)?$/);
    if (!m) return json({ error: { message: "unknown path" } }, 404);
    const [, productId, token, consume] = m.map((x) => (x ? decodeURIComponent(x) : x));
    if (googleStatus) return json({ error: { message: "boom" } }, googleStatus);
    const purchase = purchases[token];
    if (!purchase || purchase.productId !== productId) {
      return json({ error: { message: "The purchase token was not found." } }, 404);
    }
    if (consume) {
      if (consumeStatus !== 200) return json({ error: { message: "backend error" } }, consumeStatus);
      consumeCalls.push(token);
      purchase.consumptionState = 1;
      return new Response("", { status: 200 });
    }
    const { productId: _p, ...resource } = purchase;
    void _p;
    return json({ kind: "androidpublisher#productPurchase", acknowledgementState: 0, consumptionState: 0, ...resource });
  }

  // Push notifications (notifyPaid) and anything else: accept quietly.
  return json({ data: [] });
}

// ── App under test ────────────────────────────────────────────────────────

function createTestApp() {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.env = { DATABASE_URL: "pglite://memory", JWT_SECRET, ...env };
    await next();
  });
  app.route("/api/exams", examsRouter);
  return app;
}
const app = createTestApp();

async function call(method: string, url: string, body: unknown, token: string) {
  const waits: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException: () => {}, props: {} };
  const res = await app.request(
    url,
    {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    undefined,
    ctx as unknown as ExecutionContext
  );
  await Promise.allSettled(waits);
  return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

let counter = 0;
async function makeUser() {
  counter++;
  const [user] = await db()
    .insert(users)
    .values({ email: `buyer${counter}@example.org`, password: "x", firstName: "Kofi" })
    .returning();
  const token = await signToken({ sub: user.id, email: user.email, role: user.role }, JWT_SECRET);
  return { user, token };
}

async function makeExam(values: Partial<typeof exams.$inferInsert> = {}) {
  const [exam] = await db()
    .insert(exams)
    .values({ title: "Foundations", price: 3000, isPublished: true, ...values })
    .returning();
  return exam;
}

function buy(token: string, userId: string, examId: string, extra: Partial<FakePurchase> = {}) {
  purchases[token] = {
    productId: "exam_ghs_3000",
    purchaseState: 0,
    orderId: `GPA.${token}`,
    obfuscatedExternalAccountId: userId,
    obfuscatedExternalProfileId: examId,
    ...extra,
  };
}

const verify = (examId: string, purchaseToken: string, auth: string, productId = "exam_ghs_3000") =>
  call("POST", `/api/exams/${examId}/google-play/verify`, { productId, purchaseToken }, auth);

async function enrollment(userId: string, examId: string) {
  const [row] = await db()
    .select()
    .from(examEnrollments)
    .where(and(eq(examEnrollments.userId, userId), eq(examEnrollments.examId, examId)));
  return row;
}

beforeAll(async () => {
  const client = pg.client as PGlite;
  const dir = path.resolve(__dirname, "../../../drizzle");
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    for (const stmt of fs.readFileSync(path.join(dir, file), "utf8").split("--> statement-breakpoint")) {
      if (stmt.trim()) await client.exec(stmt);
    }
  }
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  publicKeyPem = await exportSPKI(publicKey);
  serviceAccount = JSON.stringify({
    type: "service_account",
    client_email: "play-verifier@test.iam.gserviceaccount.com",
    private_key: await exportPKCS8(privateKey),
    private_key_id: "key-1",
  });
  vi.stubGlobal("fetch", fakeFetch);
});

beforeEach(() => {
  env = {
    GOOGLE_PLAY_SERVICE_ACCOUNT: serviceAccount,
    GOOGLE_PLAY_API_URL: API,
    GOOGLE_OAUTH_TOKEN_URL: TOKEN_URL,
  };
  purchases = {};
  voided = [];
  consumeCalls = [];
  googleStatus = null;
  consumeStatus = 200;
  resetGooglePlayTokenCache();
});

describe("Google Play exam purchases", () => {
  it("lists the Play product for paid exams and none for free ones", async () => {
    const { token } = await makeUser();
    const paid = await makeExam();
    const free = await makeExam({ price: null, title: "Free one" });
    const custom = await makeExam({ price: 5000, googlePlayProductId: "exam_special" });
    const { data } = await call("GET", "/api/exams/published", undefined, token);
    const list = data as unknown as { id: string; googlePlayProductId: string | null }[];
    expect(list.find((e) => e.id === paid.id)?.googlePlayProductId).toBe("exam_ghs_3000");
    expect(list.find((e) => e.id === free.id)?.googlePlayProductId).toBeNull();
    expect(list.find((e) => e.id === custom.id)?.googlePlayProductId).toBe("exam_special");
  });

  it("answers 503 when the service account isn't configured", async () => {
    env = {};
    const { token } = await makeUser();
    const exam = await makeExam();
    expect((await verify(exam.id, "t-none", token)).status).toBe(503);
  });

  it("unlocks the exam for a valid purchase, records it and consumes it", async () => {
    const { user, token } = await makeUser();
    const exam = await makeExam();
    buy("tok-ok", user.id, exam.id);

    const res = await verify(exam.id, "tok-ok", token);
    expect(res.status).toBe(200);
    expect(res.data.paid).toBe(true);
    expect((await enrollment(user.id, exam.id)).paidAt).toBeTruthy();
    expect(consumeCalls).toEqual(["tok-ok"]);

    const [payment] = await db().select().from(payments).where(eq(payments.purchaseToken, "tok-ok"));
    expect(payment).toMatchObject({ provider: "google_play", status: "success", reference: "GPA.tok-ok", amount: 3000 });
    expect(payment.finalizedAt).toBeTruthy();

    const status = await call("GET", `/api/exams/${exam.id}/payment-status`, undefined, token);
    expect(status.data.paid).toBe(true);
  });

  it("is idempotent: sending the same purchase again changes nothing", async () => {
    const { user, token } = await makeUser();
    const exam = await makeExam();
    buy("tok-twice", user.id, exam.id);
    await verify(exam.id, "tok-twice", token);
    const again = await verify(exam.id, "tok-twice", token);
    expect(again.status).toBe(200);
    expect(consumeCalls).toEqual(["tok-twice"]);
    expect(await db().select().from(payments).where(eq(payments.purchaseToken, "tok-twice"))).toHaveLength(1);
  });

  it("refuses a token already used by another account", async () => {
    const a = await makeUser();
    const b = await makeUser();
    const exam = await makeExam();
    buy("tok-shared", a.user.id, exam.id);
    await verify(exam.id, "tok-shared", a.token);
    expect((await verify(exam.id, "tok-shared", b.token)).status).toBe(409);
    expect(await enrollment(b.user.id, exam.id)).toBeUndefined();
  });

  it("refuses a purchase tagged for another user or exam", async () => {
    const { user, token } = await makeUser();
    const exam = await makeExam();
    const other = await makeExam();
    buy("tok-other-exam", user.id, other.id);
    expect((await verify(exam.id, "tok-other-exam", token)).status).toBe(403);
    buy("tok-untagged", user.id, exam.id, { obfuscatedExternalAccountId: undefined });
    expect((await verify(exam.id, "tok-untagged", token)).status).toBe(403);
    expect(await enrollment(user.id, exam.id)).toBeUndefined();
  });

  it("refuses the wrong product for the exam", async () => {
    const { user, token } = await makeUser();
    const exam = await makeExam();
    buy("tok-wrong-product", user.id, exam.id);
    const res = await verify(exam.id, "tok-wrong-product", token, "exam_ghs_1000");
    expect(res.status).toBe(400);
  });

  it("refuses a free exam", async () => {
    const { user, token } = await makeUser();
    const exam = await makeExam({ price: 0 });
    buy("tok-free", user.id, exam.id);
    expect((await verify(exam.id, "tok-free", token)).status).toBe(400);
  });

  it("waits on a pending purchase (e.g. cash at a store) without unlocking", async () => {
    const { user, token } = await makeUser();
    const exam = await makeExam();
    buy("tok-pending", user.id, exam.id, { purchaseState: 2 });
    const res = await verify(exam.id, "tok-pending", token);
    expect(res.status).toBe(202);
    expect(res.data.pending).toBe(true);
    expect(consumeCalls).toHaveLength(0);
    expect(await enrollment(user.id, exam.id)).toBeUndefined();

    // Later it completes; the app sends it again.
    purchases["tok-pending"].purchaseState = 0;
    expect((await verify(exam.id, "tok-pending", token)).status).toBe(200);
    expect((await enrollment(user.id, exam.id)).paidAt).toBeTruthy();
  });

  it("refuses canceled and unknown purchases, and reports Google outages", async () => {
    const { user, token } = await makeUser();
    const exam = await makeExam();
    buy("tok-canceled", user.id, exam.id, { purchaseState: 1 });
    expect((await verify(exam.id, "tok-canceled", token)).status).toBe(400);
    expect((await verify(exam.id, "tok-unknown", token)).status).toBe(400);
    googleStatus = 500;
    buy("tok-outage", user.id, exam.id);
    expect((await verify(exam.id, "tok-outage", token)).status).toBe(502);
  });

  it("records license-tester purchases separately", async () => {
    const { user, token } = await makeUser();
    const exam = await makeExam();
    buy("tok-test", user.id, exam.id, { purchaseType: 0, orderId: undefined });
    expect((await verify(exam.id, "tok-test", token)).status).toBe(200);
    const [payment] = await db().select().from(payments).where(eq(payments.purchaseToken, "tok-test"));
    expect(payment.provider).toBe("google_play_test");
    expect(payment.reference).toMatch(/^gp_[0-9a-f]{40}$/);
  });

  it("keeps access when consuming fails, and the cron finishes it later", async () => {
    const { user, token } = await makeUser();
    const exam = await makeExam();
    buy("tok-consume-later", user.id, exam.id);
    consumeStatus = 500;
    expect((await verify(exam.id, "tok-consume-later", token)).status).toBe(200);
    expect((await enrollment(user.id, exam.id)).paidAt).toBeTruthy();
    let [payment] = await db().select().from(payments).where(eq(payments.purchaseToken, "tok-consume-later"));
    expect(payment.finalizedAt).toBeNull();

    consumeStatus = 200;
    const config = googlePlayConfig(env)!;
    expect(await retryUnfinalizedGooglePlay(db(), config)).toBeGreaterThanOrEqual(1);
    [payment] = await db().select().from(payments).where(eq(payments.purchaseToken, "tok-consume-later"));
    expect(payment.finalizedAt).toBeTruthy();
    expect(consumeCalls).toContain("tok-consume-later");
  });

  it("revokes access when Google reports a refund, and the token can't be reused", async () => {
    const { user, token } = await makeUser();
    const exam = await makeExam();
    buy("tok-refund", user.id, exam.id);
    await verify(exam.id, "tok-refund", token);

    voided = [{ purchaseToken: "tok-refund", orderId: "GPA.tok-refund" }];
    expect(await processGooglePlayRefunds(db(), googlePlayConfig(env)!)).toBe(1);
    const [payment] = await db().select().from(payments).where(eq(payments.purchaseToken, "tok-refund"));
    expect(payment.status).toBe("refunded");
    expect((await enrollment(user.id, exam.id)).paidAt).toBeNull();

    const again = await verify(exam.id, "tok-refund", token);
    expect(again.status).toBe(400);
    expect(again.data.error).toBe("This purchase was refunded");
  });

  it("a refund of one purchase keeps access bought by another", async () => {
    const { user, token } = await makeUser();
    const exam = await makeExam();
    buy("tok-first", user.id, exam.id);
    buy("tok-second", user.id, exam.id);
    await verify(exam.id, "tok-first", token);
    await verify(exam.id, "tok-second", token);
    voided = [{ purchaseToken: "tok-first" }];
    await processGooglePlayRefunds(db(), googlePlayConfig(env)!);
    expect((await enrollment(user.id, exam.id)).paidAt).toBeTruthy();
  });
});
