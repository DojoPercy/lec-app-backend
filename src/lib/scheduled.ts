import { and, eq, gt, lt } from "drizzle-orm";
import { sql } from "drizzle-orm";
import { createDb, type Db } from "../db";
import { passwordResets, payments } from "../db/schema";
import { pruneThrottle } from "./auth-throttle";
import { processReceipts } from "./expo-push";
import { processGooglePlayRefunds, reconcilePayment, retryUnfinalizedGooglePlay } from "./exam-payment";
import { googlePlayConfig, type GooglePlayEnv } from "./google-play";
import { syncPodcasts } from "./podcast-feed";
import { notifyPaid, notifyUsers, pushConfig, type NewNotification, type NotifyEnv } from "./notify";

export type ScheduledEnv = NotifyEnv & GooglePlayEnv & {
  DATABASE_URL: string;
  PAYSTACK_SECRET_KEY?: string;
  PAYSTACK_BASE_URL?: string;
};

/** Cron schedules (also in wrangler.json). */
export const CRON_FREQUENT = "*/15 * * * *";
// 18:00 UTC = 6 pm in Ghana: after work/school, before it's late.
export const CRON_DAILY_REMINDERS = "0 18 * * *";

const INACTIVE_DAYS = 3;
/** How long a new enrolment gets the "start your first lesson" nudges. */
const START_NUDGE_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Bucket number for "at most once per N days" dedupe keys. */
function period(days: number, now = Date.now()): number {
  return Math.floor(now / (days * DAY_MS));
}

export async function runScheduled(cron: string, env: ScheduledEnv): Promise<Record<string, unknown>> {
  const db = createDb(env.DATABASE_URL);
  if (cron === CRON_DAILY_REMINDERS) {
    const auth = await pruneAuthData(db).catch((err) => {
      console.error("[cron] auth cleanup failed:", err);
      return { error: String(err) };
    });
    const googlePlay = googlePlayConfig(env);
    const refunds = googlePlay
      ? await processGooglePlayRefunds(db, googlePlay).catch((err) => {
          console.error("[cron] Google Play refunds failed:", err);
          return { error: String(err) };
        })
      : null;
    return { ...(await sendDailyReminders(db, env)), auth, googlePlayRefunds: refunds };
  }
  return runFrequentJobs(db, env);
}

/** Daily: drop stale sign-in counters and reset codes expired over a day ago. */
export async function pruneAuthData(db: Db): Promise<{ throttle: number; resetCodes: number }> {
  const throttle = await pruneThrottle(db);
  const codes = await db
    .delete(passwordResets)
    .where(sql`${passwordResets.expiresAt} < (now() at time zone 'utc') - interval '1 day'`)
    .returning({ id: passwordResets.id });
  return { throttle, resetCodes: codes.length };
}

/** Every 15 min: delivery receipts + catch payments whose webhook never arrived. */
export async function runFrequentJobs(db: Db, env: ScheduledEnv): Promise<Record<string, unknown>> {
  const config = pushConfig(env);
  const receipts = await processReceipts(db, config);

  let reconciled = 0;
  if (env.PAYSTACK_SECRET_KEY) {
    const paystack = { secretKey: env.PAYSTACK_SECRET_KEY, baseUrl: env.PAYSTACK_BASE_URL };
    const pending = await db
      .select()
      .from(payments)
      .where(
        and(
          eq(payments.provider, "paystack"),
          eq(payments.status, "pending"),
          lt(payments.createdAt, new Date(Date.now() - 2 * 60 * 1000).toISOString()),
          gt(payments.createdAt, new Date(Date.now() - 2 * DAY_MS).toISOString())
        )
      )
      .limit(50);
    for (const payment of pending) {
      try {
        await reconcilePayment(db, paystack, payment, async (p) => {
          reconciled++;
          await notifyPaid(db, config, p);
        });
      } catch (err) {
        console.error("[cron] reconcile failed:", payment.reference, err);
      }
    }
  }

  const googlePlay = googlePlayConfig(env);
  const consumed = googlePlay
    ? await retryUnfinalizedGooglePlay(db, googlePlay).catch((err) => {
        console.error("[cron] Google Play consume retry failed:", err);
        return 0;
      })
    : 0;

  // The feeds change at most daily, so look once an hour (first run of each hour).
  const podcasts = new Date().getUTCMinutes() < 15 ? await syncPodcasts(db, env) : null;

  return { receipts, reconciled, googlePlayConsumed: consumed, podcasts };
}

/** Daily: nudge people who stalled. Each reminder is deduped per period. */
export async function sendDailyReminders(db: Db, env: ScheduledEnv): Promise<Record<string, unknown>> {
  const config = pushConfig(env);
  const items: NewNotification[] = [];

  // 1. Started a course, not finished, hasn't opened the app for 3+ days.
  const stalled = await db.execute<{
    userId: string;
    courseId: string;
    title: string;
    total: number;
    done: number;
    enrolledDays: number;
  }>(sql`
    select e."userId", e."courseId", c.title,
           floor(extract(epoch from (now() - min(e."createdAt"))) / 86400)::int as "enrolledDays",
           count(s.id)::int as total,
           (count(p.id) filter (where p.completed))::int as done
    from enrollments e
    join courses c on c.id = e."courseId"
    join sections s on s."courseId" = e."courseId"
    left join progress p on p."sectionId" = s.id and p."userId" = e."userId"
    where e."createdAt" < now() - make_interval(days => ${INACTIVE_DAYS})
      and not exists (
        select 1 from push_tokens t
        where t."userId" = e."userId"
          and t."lastSeenAt" > now() - make_interval(days => ${INACTIVE_DAYS})
      )
    group by e."userId", e."courseId", c.title
    having (count(p.id) filter (where p.completed)) < count(s.id)
  `);
  for (const r of stalled.rows) {
    // Brand-new enrolments that never started get the "start" nudges below instead.
    if (r.done === 0 && r.enrolledDays <= START_NUDGE_DAYS) continue;
    items.push({
      userId: r.userId,
      type: "reminder_continue_course",
      title: `Keep going with ${r.title}`,
      body:
        r.done > 0
          ? `You've completed ${r.done} of ${r.total} lessons. Pick up where you left off.`
          : `Your ${r.total} lessons are waiting. Start the first one today.`,
      data: { url: "/(screens)/course-detail", params: { courseId: r.courseId } },
      dedupeKey: `continue:${r.courseId}:${period(7)}`,
    });
  }

  // 1b. Enrolled but never watched a lesson: a gentle nudge a day later and a
  // firmer one on day 4, then the weekly "continue" reminder takes over after two weeks.
  const neverStarted = await db.execute<{ userId: string; courseId: string; title: string; lessons: number; days: number }>(sql`
    select e."userId", e."courseId", c.title,
           (select count(*)::int from sections s where s."courseId" = e."courseId") as lessons,
           floor(extract(epoch from (now() - e."createdAt")) / 86400)::int as days
    from enrollments e
    join courses c on c.id = e."courseId"
    where e."createdAt" < now() - interval '20 hours'
      and e."createdAt" > now() - make_interval(days => ${START_NUDGE_DAYS})
      and exists (select 1 from sections s where s."courseId" = e."courseId")
      and not exists (
        select 1 from progress p join sections s on s.id = p."sectionId"
        where s."courseId" = e."courseId" and p."userId" = e."userId" and p.completed
      )
  `);
  for (const r of neverStarted.rows) {
    const late = r.days >= 4;
    items.push({
      userId: r.userId,
      type: "reminder_start_course",
      title: late ? `Still thinking about ${r.title}?` : `Ready to start ${r.title}?`,
      body: late
        ? "Your first lesson is a short one. Take 10 minutes today and get going."
        : r.lessons === 1
          ? "Your lesson is waiting. Start it now, it only takes a few minutes."
          : `Your ${r.lessons} lessons are waiting. Start with lesson 1 today.`,
      data: { url: "/(screens)/course-detail", params: { courseId: r.courseId } },
      dedupeKey: `start:${r.courseId}:${late ? "late" : "first"}`,
    });
  }

  // 2. Finished every lesson of a course whose exam they haven't passed.
  const examReady = await db.execute<{ userId: string; examId: string; examTitle: string; courseId: string }>(sql`
    select e."userId", x.id as "examId", x.title as "examTitle", x."courseId"
    from enrollments e
    join exams x on x."courseId" = e."courseId" and x."isPublished" = true
    where not exists (
        select 1 from sections s
        left join progress p on p."sectionId" = s.id and p."userId" = e."userId" and p.completed
        where s."courseId" = e."courseId" and p.id is null
      )
      and exists (select 1 from sections s where s."courseId" = e."courseId")
      and not exists (
        select 1 from exam_attempts a
        where a."userId" = e."userId" and a."examId" = x.id and a.passed
      )
  `);
  for (const r of examReady.rows) {
    items.push({
      userId: r.userId,
      type: "reminder_exam_ready",
      title: "You're ready for the exam",
      body: `You've finished all the lessons. Take "${r.examTitle}" to earn your certificate.`,
      data: { url: "/(exams)/details", params: { examId: r.examId, courseId: r.courseId } },
      dedupeKey: `exam-ready:${r.examId}:${period(14)}`,
    });
  }

  // 3. Started paying for an exam (1-48 h ago) but never finished.
  const unpaid = await db.execute<{ userId: string; examId: string; examTitle: string }>(sql`
    select distinct p."userId", p."examId", x.title as "examTitle"
    from payments p
    join exams x on x.id = p."examId"
    where p.status in ('pending', 'failed')
      and p."createdAt" between now() - interval '48 hours' and now() - interval '1 hour'
      and not exists (
        select 1 from exam_enrollments en
        where en."userId" = p."userId" and en."examId" = p."examId" and en."paidAt" is not null
      )
  `);
  for (const r of unpaid.rows) {
    items.push({
      userId: r.userId,
      type: "reminder_finish_payment",
      title: "Finish your exam payment",
      body: `Your payment for "${r.examTitle}" wasn't completed. Tap to finish it and start your exam.`,
      data: { url: "/(exams)/details", params: { examId: r.examId } },
      dedupeKey: `finish-payment:${r.examId}:${period(7)}`,
    });
  }

  const sent = await notifyUsers(db, config, items);
  return {
    candidates: { continueCourse: stalled.rows.length, startCourse: neverStarted.rows.length, examReady: examReady.rows.length, finishPayment: unpaid.rows.length },
    sent,
  };
}
