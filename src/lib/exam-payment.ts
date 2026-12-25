import { eq, and, desc, inArray, isNull } from "drizzle-orm";
import type { Db } from "../db";
import { examEnrollments, exams, payments, type Exam, type Payment } from "../db/schema";
import { verifyTransaction, type PaystackConfig } from "./paystack";
import {
  consumeProductPurchase,
  defaultProductId,
  getProductPurchase,
  GooglePlayError,
  listVoidedPurchases,
  type GooglePlayConfig,
  type ProductPurchase,
} from "./google-play";

export const EXAM_CURRENCY = "GHS";

/** Exams with no price (or 0) can be taken without paying. */
export function isExamFree(exam: Pick<Exam, "price">): boolean {
  return !exam.price || exam.price <= 0;
}

export async function hasPaidForExam(
  db: Db,
  userId: string,
  examId: string
): Promise<boolean> {
  const [enrollment] = await db
    .select({ paidAt: examEnrollments.paidAt })
    .from(examEnrollments)
    .where(and(eq(examEnrollments.userId, userId), eq(examEnrollments.examId, examId)))
    .limit(1);
  return Boolean(enrollment?.paidAt);
}

/**
 * Mark a payment successful and give the user access to its exam.
 * Idempotent: safe to call from the webhook, status polling and the cron.
 * Returns true when this call is the one that confirmed it.
 */
export async function fulfillPayment(db: Db, payment: Payment): Promise<boolean> {
  const now = new Date().toISOString();

  const updated = await db
    .update(payments)
    .set({ status: "success", paidAt: now })
    .where(and(eq(payments.id, payment.id), eq(payments.status, "pending")))
    .returning({ id: payments.id });

  await db
    .insert(examEnrollments)
    .values({ userId: payment.userId, examId: payment.examId, paidAt: now })
    .onConflictDoNothing();

  // Already enrolled (unpaid): record the payment on the existing enrollment.
  const [enrollment] = await db
    .select({ id: examEnrollments.id, paidAt: examEnrollments.paidAt })
    .from(examEnrollments)
    .where(
      and(
        eq(examEnrollments.userId, payment.userId),
        eq(examEnrollments.examId, payment.examId)
      )
    )
    .limit(1);
  if (enrollment && !enrollment.paidAt) {
    await db
      .update(examEnrollments)
      .set({ paidAt: now })
      .where(eq(examEnrollments.id, enrollment.id));
  }

  // True only for the call that moved it from pending to success.
  return updated.length > 0;
}

/**
 * Check a Paystack transaction and fulfil it if it succeeded for the full
 * amount. Returns true when the payment is (now) successful.
 */
export async function reconcilePayment(
  db: Db,
  config: PaystackConfig,
  payment: Payment,
  onConfirmed?: (payment: Payment) => Promise<void>
): Promise<boolean> {
  if (payment.status === "success") return true;

  const tx = await verifyTransaction(config, payment.reference);
  const paidInFull =
    tx.status === "success" &&
    tx.amount >= payment.amount &&
    tx.currency.toUpperCase() === payment.currency.toUpperCase();

  if (paidInFull) {
    if ((await fulfillPayment(db, payment)) && onConfirmed) await onConfirmed(payment);
    return true;
  }
  if (tx.status === "failed" || tx.status === "abandoned") {
    await db
      .update(payments)
      .set({ status: "failed" })
      .where(and(eq(payments.id, payment.id), eq(payments.status, "pending")));
  }
  return false;
}

/** The user's most recent still-pending payment for an exam, if any. */
export async function latestPendingPayment(
  db: Db,
  userId: string,
  examId: string
): Promise<Payment | undefined> {
  const [payment] = await db
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.userId, userId),
        eq(payments.examId, examId),
        eq(payments.provider, "paystack"),
        eq(payments.status, "pending")
      )
    )
    .orderBy(desc(payments.createdAt))
    .limit(1);
  return payment;
}

// ── Google Play ───────────────────────────────────────────────────────────

/** The Play product that unlocks this exam, or null if it's free. */
export function examProductId(exam: Pick<Exam, "price" | "googlePlayProductId">): string | null {
  if (isExamFree(exam)) return null;
  return exam.googlePlayProductId || defaultProductId(exam.price as number, EXAM_CURRENCY);
}

export type GooglePlayVerifyResult =
  | { ok: true; newlyConfirmed: boolean; payment: Payment }
  | { ok: false; pending: true }
  | { ok: false; pending?: false; status: 400 | 403 | 409 | 502; error: string };

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Verify a Google Play purchase with Google and, if it's a completed
 * purchase of this exam's product by this user, unlock the exam and consume
 * the purchase. Idempotent: the same token can be sent again (app restart,
 * retry) and returns the existing payment.
 */
export async function verifyGooglePlayPurchase(
  db: Db,
  config: GooglePlayConfig,
  input: { userId: string; exam: Exam; productId: string; purchaseToken: string }
): Promise<GooglePlayVerifyResult> {
  const { userId, exam, productId, purchaseToken } = input;

  const expectedProduct = examProductId(exam);
  if (!expectedProduct) return { ok: false, status: 400, error: "This exam is free" };
  if (productId !== expectedProduct) {
    return { ok: false, status: 400, error: "This purchase is for a different product" };
  }

  const [known] = await db.select().from(payments).where(eq(payments.purchaseToken, purchaseToken)).limit(1);
  if (known && (known.userId !== userId || known.examId !== exam.id)) {
    return { ok: false, status: 409, error: "This purchase was already used for another exam or account" };
  }
  if (known?.status === "refunded") {
    return { ok: false, status: 400, error: "This purchase was refunded" };
  }

  let purchase: ProductPurchase;
  try {
    purchase = await getProductPurchase(config, productId, purchaseToken);
  } catch (err) {
    if (err instanceof GooglePlayError && [400, 404, 410].includes(err.status)) {
      return { ok: false, status: 400, error: "Google Play couldn't find this purchase" };
    }
    console.error("[google-play] verify failed:", err);
    return { ok: false, status: 502, error: "Couldn't check the purchase with Google Play. Please try again." };
  }

  if (purchase.purchaseState === 2) return { ok: false, pending: true };
  if (purchase.purchaseState !== 0) {
    return { ok: false, status: 400, error: "This purchase was canceled" };
  }

  // The app tags every purchase with the user and exam (obfuscated IDs), so
  // a token can't be replayed by another account or applied to another exam.
  if (purchase.obfuscatedExternalAccountId !== userId || purchase.obfuscatedExternalProfileId !== exam.id) {
    return { ok: false, status: 403, error: "This purchase doesn't belong to this account and exam" };
  }

  let payment = known;
  if (!payment) {
    const reference = purchase.orderId || `gp_${(await sha256Hex(purchaseToken)).slice(0, 40)}`;
    await db
      .insert(payments)
      .values({
        userId,
        examId: exam.id,
        provider: purchase.purchaseType === 0 ? "google_play_test" : "google_play",
        reference,
        purchaseToken,
        amount: exam.price as number,
        currency: EXAM_CURRENCY,
      })
      .onConflictDoNothing();
    [payment] = await db.select().from(payments).where(eq(payments.purchaseToken, purchaseToken)).limit(1);
    if (!payment || payment.userId !== userId || payment.examId !== exam.id) {
      return { ok: false, status: 409, error: "This purchase was already used for another exam or account" };
    }
  }

  const newlyConfirmed = await fulfillPayment(db, payment);
  await finalizeGooglePlayPayment(db, config, { ...payment, status: "success" }, purchase.consumptionState === 1);
  return { ok: true, newlyConfirmed, payment };
}

/**
 * Consume a granted purchase so the same product can be bought again (for
 * another exam at that price). Failure is logged and retried by the cron;
 * access is already granted.
 */
export async function finalizeGooglePlayPayment(
  db: Db,
  config: GooglePlayConfig,
  payment: Payment,
  alreadyConsumed = false
): Promise<boolean> {
  if (payment.finalizedAt || !payment.purchaseToken || payment.status !== "success") return Boolean(payment.finalizedAt);
  const [exam] = await db.select().from(exams).where(eq(exams.id, payment.examId)).limit(1);
  const productId = exam ? examProductId(exam) : null;
  if (!productId) return false;
  try {
    if (!alreadyConsumed) await consumeProductPurchase(config, productId, payment.purchaseToken);
  } catch (err) {
    // Already consumed elsewhere: Google answers 400 with a "consumed" message.
    if (!(err instanceof GooglePlayError && /consum/i.test(err.message))) {
      console.error("[google-play] consume failed:", payment.reference, err);
      return false;
    }
  }
  await db.update(payments).set({ finalizedAt: new Date().toISOString() }).where(eq(payments.id, payment.id));
  return true;
}

/** Cron: consume granted Play purchases whose consume call failed earlier. */
export async function retryUnfinalizedGooglePlay(db: Db, config: GooglePlayConfig): Promise<number> {
  const rows = await db
    .select()
    .from(payments)
    .where(
      and(
        inArray(payments.provider, ["google_play", "google_play_test"]),
        eq(payments.status, "success"),
        isNull(payments.finalizedAt)
      )
    )
    .limit(50);
  let done = 0;
  for (const row of rows) if (await finalizeGooglePlayPayment(db, config, row)) done++;
  return done;
}

/**
 * Cron: revoke exams whose Play purchase was refunded or charged back.
 * Access stays if the user has another successful payment for that exam.
 */
export async function processGooglePlayRefunds(
  db: Db,
  config: GooglePlayConfig,
  lookbackDays = 3
): Promise<number> {
  const voided = await listVoidedPurchases(config, Date.now() - lookbackDays * 24 * 60 * 60 * 1000);
  let revoked = 0;
  for (const v of voided) {
    const [payment] = await db
      .update(payments)
      .set({ status: "refunded" })
      .where(and(eq(payments.purchaseToken, v.purchaseToken), eq(payments.status, "success")))
      .returning();
    if (!payment) continue;
    revoked++;
    const [stillPaid] = await db
      .select({ id: payments.id })
      .from(payments)
      .where(and(eq(payments.userId, payment.userId), eq(payments.examId, payment.examId), eq(payments.status, "success")))
      .limit(1);
    if (!stillPaid) {
      await db
        .update(examEnrollments)
        .set({ paidAt: null })
        .where(and(eq(examEnrollments.userId, payment.userId), eq(examEnrollments.examId, payment.examId)));
    }
  }
  return revoked;
}
