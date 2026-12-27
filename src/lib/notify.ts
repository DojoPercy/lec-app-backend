import { and, eq, gt, inArray, sql } from "drizzle-orm";
import type { Db } from "../db";
import { enrollments, exams, notifications, users, type Payment } from "../db/schema";
import { sendPushes, tokensForUsers, type ExpoPushConfig } from "./expo-push";

export type NotificationType =
  | "payment_confirmed"
  | "certificate_earned"
  | "course_enrolled"
  | "reminder_continue_course"
  | "reminder_exam_ready"
  | "reminder_finish_payment"
  | "reminder_start_course"
  | "course_new_lesson"
  | "podcast_episode"
  | "announcement";

/** Reminder types respect the user's "reminders" preference; the rest always go out. */
const REMINDER_TYPES: NotificationType[] = [
  "reminder_continue_course",
  "reminder_exam_ready",
  "reminder_finish_payment",
  "reminder_start_course",
  "course_new_lesson",
];

/**
 * Nudges that are capped so nobody is nagged: at most 1 a day and 3 a week per
 * person, and only the most useful one when several are due at once. Lower
 * number = more useful. Event pushes (payments, certificates, a new lesson,
 * a new episode) are never capped.
 */
const NUDGE_PRIORITY: Partial<Record<NotificationType, number>> = {
  reminder_exam_ready: 1,
  reminder_start_course: 2,
  reminder_continue_course: 3,
};
export const NUDGES_PER_DAY = 1;
export const NUDGES_PER_WEEK = 3;

export type NewNotification = {
  userId: string;
  type: NotificationType;
  title: string;
  body: string;
  /**
   * Where a tap should take the user. `url` is an app route, e.g.
   * "/(exams)/details" with `params: { examId }`.
   */
  data?: { url?: string; params?: Record<string, string> } & Record<string, unknown>;
  /** Same key for the same user = sent once only. */
  dedupeKey?: string;
};

export type NotifyEnv = {
  EXPO_PUSH_URL?: string;
  EXPO_ACCESS_TOKEN?: string;
};

export function pushConfig(env: NotifyEnv): ExpoPushConfig {
  return { baseUrl: env.EXPO_PUSH_URL, accessToken: env.EXPO_ACCESS_TOKEN };
}

/**
 * Store notifications in the inbox and push the ones that are new.
 * Returns how many were created (duplicates by dedupeKey are skipped).
 */
export async function notifyUsers(db: Db, config: ExpoPushConfig, items: NewNotification[]): Promise<number> {
  if (items.length === 0) return 0;

  // Drop reminders for users who turned reminders off.
  const reminderUserIds = [
    ...new Set(items.filter((i) => REMINDER_TYPES.includes(i.type)).map((i) => i.userId)),
  ];
  let optedOut = new Set<string>();
  if (reminderUserIds.length > 0) {
    const rows = await db
      .select({ id: users.id, notifyReminders: users.notifyReminders })
      .from(users)
      .where(inArray(users.id, reminderUserIds));
    optedOut = new Set(rows.filter((r) => !r.notifyReminders).map((r) => r.id));
  }
  let wanted = items.filter((i) => !(REMINDER_TYPES.includes(i.type) && optedOut.has(i.userId)));
  wanted = await capNudges(db, wanted);
  if (wanted.length === 0) return 0;

  const created = await db
    .insert(notifications)
    .values(
      wanted.map((i) => ({
        userId: i.userId,
        type: i.type,
        title: i.title,
        body: i.body,
        data: i.data ?? null,
        dedupeKey: i.dedupeKey ?? null,
      }))
    )
    .onConflictDoNothing()
    .returning();

  if (created.length === 0) return 0;

  const tokens = await tokensForUsers(db, [...new Set(created.map((n) => n.userId))]);
  const messages = created.flatMap((n) =>
    tokens
      .filter((t) => t.userId === n.userId)
      .map((t) => ({
        to: t.token,
        title: n.title,
        body: n.body,
        data: { ...((n.data as Record<string, unknown>) ?? {}), notificationId: n.id },
      }))
  );
  await sendPushes(db, config, messages);

  return created.length;
}

/** Applies the daily/weekly nudge cap (see NUDGE_PRIORITY). Other notifications pass through. */
async function capNudges(db: Db, items: NewNotification[]): Promise<NewNotification[]> {
  const nudges = items.filter((i) => i.type in NUDGE_PRIORITY);
  if (nudges.length === 0) return items;

  const nudgeTypes = Object.keys(NUDGE_PRIORITY);
  const userIds = [...new Set(nudges.map((i) => i.userId))];
  const recent = await db
    .select({
      userId: notifications.userId,
      day: sql<number>`count(*) filter (where ${notifications.createdAt} > (now() at time zone 'utc') - interval '1 day')::int`,
      week: sql<number>`count(*)::int`,
    })
    .from(notifications)
    .where(
      and(
        inArray(notifications.userId, userIds),
        inArray(notifications.type, nudgeTypes),
        gt(notifications.createdAt, sql`(now() at time zone 'utc') - interval '7 days'`)
      )
    )
    .groupBy(notifications.userId);
  const blocked = new Set(recent.filter((r) => r.day >= NUDGES_PER_DAY || r.week >= NUDGES_PER_WEEK).map((r) => r.userId));

  // One nudge per person per run: the most useful one.
  const best = new Map<string, NewNotification>();
  for (const n of nudges) {
    if (blocked.has(n.userId)) continue;
    const cur = best.get(n.userId);
    if (!cur || NUDGE_PRIORITY[n.type]! < NUDGE_PRIORITY[cur.type]!) best.set(n.userId, n);
  }
  return items.filter((i) => !(i.type in NUDGE_PRIORITY) || best.get(i.userId) === i);
}

// --- Event notifications ---

export async function notifyPaymentConfirmed(
  db: Db,
  config: ExpoPushConfig,
  p: { userId: string; paymentId: string; examId: string; examTitle: string }
): Promise<void> {
  await notifyUsers(db, config, [
    {
      userId: p.userId,
      type: "payment_confirmed",
      title: "Payment confirmed",
      body: `You can now take "${p.examTitle}". Good luck!`,
      data: { url: "/(exams)/details", params: { examId: p.examId } },
      dedupeKey: `paid:${p.paymentId}`,
    },
  ]);
}

export async function notifyCertificateEarned(
  db: Db,
  config: ExpoPushConfig,
  c: { userId: string; certificateId: string; examTitle: string }
): Promise<void> {
  await notifyUsers(db, config, [
    {
      userId: c.userId,
      type: "certificate_earned",
      title: "Congratulations! 🎉",
      body: `You passed "${c.examTitle}" and earned your certificate.`,
      data: { url: "/(exams)/certificate", params: { certificateId: c.certificateId } },
      dedupeKey: `certificate:${c.certificateId}`,
    },
  ]);
}

export async function notifyEnrolled(
  db: Db,
  config: ExpoPushConfig,
  e: { userId: string; courseId: string; courseTitle: string; lessons: number }
): Promise<void> {
  const lessons = e.lessons === 1 ? "1 lesson" : `${e.lessons} lessons`;
  await notifyUsers(db, config, [
    {
      userId: e.userId,
      type: "course_enrolled",
      title: `You're enrolled in ${e.courseTitle} 🎉`,
      body: e.lessons > 0 ? `${lessons} waiting for you. Start with lesson 1 whenever you're ready.` : "Tap to open the course.",
      data: { url: "/(screens)/course-detail", params: { courseId: e.courseId } },
      // Once per course: re-enrolling never notifies again.
      dedupeKey: `enrolled:${e.courseId}`,
    },
  ]);
}

/** "Payment confirmed" for a payment row (looks up the exam title). */
export async function notifyPaid(db: Db, config: ExpoPushConfig, payment: Payment): Promise<void> {
  const [exam] = await db.select({ title: exams.title }).from(exams).where(eq(exams.id, payment.examId)).limit(1);
  await notifyPaymentConfirmed(db, config, {
    userId: payment.userId,
    paymentId: payment.id,
    examId: payment.examId,
    examTitle: exam?.title ?? "your exam",
  });
}

/** Newest lesson added to a course: tell everyone enrolled in it. */
export async function notifyNewLesson(
  db: Db,
  config: ExpoPushConfig,
  l: { courseId: string; courseTitle: string; sectionId: string; lessonTitle: string }
): Promise<number> {
  const enrolled = await db.select({ userId: enrollments.userId }).from(enrollments).where(eq(enrollments.courseId, l.courseId));
  return notifyUsers(
    db,
    config,
    enrolled.map((e) => ({
      userId: e.userId,
      type: "course_new_lesson" as const,
      title: `New lesson: ${l.lessonTitle}`,
      body: `A new lesson was added to ${l.courseTitle}. Tap to watch it.`,
      data: { url: "/(screens)/course-detail", params: { courseId: l.courseId } },
      dedupeKey: `lesson:${l.sectionId}`,
    }))
  );
}
