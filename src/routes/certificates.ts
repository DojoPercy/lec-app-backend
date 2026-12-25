import { Hono } from "hono";
import { eq, and } from "drizzle-orm";
import { createDb } from "../db";
import { certificates } from "../db/schema";
import { authGuard } from "../middleware/auth";
import type { JwtPayload } from "../lib/jwt";

type Env = {
  Bindings: {
    DATABASE_URL: string;
    JWT_SECRET: string;
  };
  Variables: {
    user: JwtPayload;
  };
};

const certificatesRouter = new Hono<Env>();

// Everything the app needs to render a certificate without extra requests.
const certificateWith = {
  user: {
    columns: { firstName: true, lastName: true, email: true },
  },
  exam: {
    columns: { id: true, title: true, passingScore: true },
    with: { course: { columns: { id: true, title: true } } },
  },
} as const;

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function verifyPage(body: string, status: "valid" | "invalid"): string {
  const accent = status === "valid" ? "#28B446" : "#F14336";
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/><meta name="robots" content="noindex"/>
<title>Certificate verification · Love Economy Church</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;
background:#F5F9FF;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#202244}
.card{width:100%;max-width:440px;background:#fff;border-radius:20px;border:1px solid #E8F1FF;box-shadow:0 10px 30px rgba(32,34,68,.08);overflow:hidden}
.top{background:#202244;color:#fff;text-align:center;padding:22px 20px;font-size:12px;letter-spacing:3px;font-weight:700}
.main{padding:28px 24px;text-align:center}
.badge{display:inline-block;padding:6px 14px;border-radius:99px;font-size:13px;font-weight:700;color:${accent};background:${accent}1A}
h1{font-size:24px;margin:16px 0 4px}.muted{color:#6B7280;font-size:13px}
dl{margin:22px 0 0;text-align:left;border-top:1px solid #E8F1FF}
dt{font-size:11px;letter-spacing:1px;text-transform:uppercase;color:#6B7280;font-weight:700;margin-top:14px}
dd{margin:3px 0 0;font-size:15px;font-weight:600}
</style></head><body><div class="card"><div class="top">LOVE ECONOMY CHURCH</div><div class="main">${body}</div></div></body></html>`;
}

// Public: opened by the QR code printed on the PDF certificate. Shows only what
// is on the certificate itself (no email), so anyone can confirm it is genuine.
certificatesRouter.get("/verify/:number", async (c) => {
  const number = c.req.param("number").trim().toUpperCase();
  const db = createDb(c.env.DATABASE_URL);

  const certificate = await db.query.certificates.findFirst({
    where: eq(certificates.certificateNumber, number),
    with: certificateWith,
  });

  if (!certificate) {
    return c.html(
      verifyPage(
        `<span class="badge">Not verified</span><h1>Certificate not found</h1>
<p class="muted">We have no certificate numbered <b>${escapeHtml(number)}</b>. Check the number and try again.</p>`,
        "invalid"
      ),
      404
    );
  }

  const holder = [certificate.user.firstName, certificate.user.lastName].filter(Boolean).join(" ").trim() || "Certificate holder";
  const issued = new Date(certificate.issuedAt.replace(" ", "T") + "Z").toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
  const course = certificate.exam.course?.title;

  return c.html(
    verifyPage(
      `<span class="badge">✓ Verified certificate</span><h1>${escapeHtml(holder)}</h1>
<p class="muted">passed the examination below</p>
<dl>
<dt>Examination</dt><dd>${escapeHtml(certificate.exam.title)}</dd>
${course ? `<dt>Course</dt><dd>${escapeHtml(course)}</dd>` : ""}
<dt>Score</dt><dd>${certificate.score}% (pass mark ${certificate.exam.passingScore}%)</dd>
<dt>Date issued</dt><dd>${escapeHtml(issued)}</dd>
<dt>Certificate no.</dt><dd>${escapeHtml(certificate.certificateNumber)}</dd>
</dl>`,
      "valid"
    )
  );
});

certificatesRouter.get("/", authGuard, async (c) => {
  const user = c.get("user");
  const db = createDb(c.env.DATABASE_URL);

  const mine = await db.query.certificates.findMany({
    where: eq(certificates.userId, user.sub),
    with: certificateWith,
    orderBy: (certificates, { desc }) => [desc(certificates.issuedAt)],
  });

  return c.json(mine);
});

certificatesRouter.get("/:id", authGuard, async (c) => {
  const { id } = c.req.param();
  const user = c.get("user");
  const db = createDb(c.env.DATABASE_URL);

  const certificate = await db.query.certificates.findFirst({
    where: and(eq(certificates.id, id), eq(certificates.userId, user.sub)),
    with: certificateWith,
  });

  if (!certificate) {
    return c.json({ error: "Certificate not found" }, 404);
  }

  return c.json(certificate);
});

export default certificatesRouter;
