// Transactional email through Resend (https://resend.com/docs/api-reference/emails/send-email).
// Configure with RESEND_API_KEY and EMAIL_FROM; see .dev.vars.example.

export type EmailEnv = {
  RESEND_API_KEY?: string;
  /** e.g. "WTGF <support@yourdomain.com>". The domain must be verified in Resend. */
  EMAIL_FROM?: string;
  /** Optional address replies go to, e.g. support@yourdomain.com. */
  EMAIL_REPLY_TO?: string;
  /** Name used in email copy. Defaults to WTGF. */
  APP_NAME?: string;
  /** Override for tests. */
  RESEND_API_URL?: string;
};

export type EmailMessage = { to: string; subject: string; html: string; text: string };

export type SendResult = { ok: true; id: string } | { ok: false; error: string };

export function isEmailConfigured(env: EmailEnv): boolean {
  return Boolean(env.RESEND_API_KEY && env.EMAIL_FROM);
}

export function appName(env: EmailEnv): string {
  return env.APP_NAME?.trim() || "WTGF";
}

export async function sendEmail(env: EmailEnv, message: EmailMessage): Promise<SendResult> {
  if (!isEmailConfigured(env)) return { ok: false, error: "Email is not configured" };

  let res: Response;
  try {
    res = await fetch(env.RESEND_API_URL || "https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: env.EMAIL_FROM,
        to: [message.to],
        subject: message.subject,
        html: message.html,
        text: message.text,
        ...(env.EMAIL_REPLY_TO ? { reply_to: env.EMAIL_REPLY_TO } : {}),
      }),
    });
  } catch (err) {
    return { ok: false, error: `Resend unreachable: ${err instanceof Error ? err.message : String(err)}` };
  }

  const data = (await res.json().catch(() => ({}))) as { id?: string; message?: string; name?: string };
  if (!res.ok || !data.id) {
    return { ok: false, error: `Resend ${res.status}: ${data.name ?? ""} ${data.message ?? ""}`.trim() };
  }
  return { ok: true, id: data.id };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!
  );
}

export function passwordResetEmail(opts: {
  app: string;
  firstName: string | null;
  code: string;
  minutes: number;
}): Omit<EmailMessage, "to"> {
  const greeting = opts.firstName?.trim() ? `Hi ${opts.firstName.trim()},` : "Hi,";
  const subject = `${opts.code} is your ${opts.app} password reset code`;
  const text = [
    greeting,
    "",
    `Use this code to reset your ${opts.app} password:`,
    "",
    opts.code,
    "",
    `It expires in ${opts.minutes} minutes. If you didn't ask to reset your password, ignore this email: your password stays the same.`,
  ].join("\n");
  const app = escapeHtml(opts.app);
  const html = `<!DOCTYPE html>
<html><body style="margin:0;padding:24px;background:#f4f5f9;font-family:Arial,Helvetica,sans-serif;color:#151A3C">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:12px;padding:32px">
    <tr><td>
      <h1 style="margin:0 0 16px;font-size:20px">Reset your ${app} password</h1>
      <p style="margin:0 0 16px;font-size:15px;line-height:22px">${escapeHtml(greeting)}</p>
      <p style="margin:0 0 16px;font-size:15px;line-height:22px">Enter this code in the app to choose a new password:</p>
      <p style="margin:0 0 24px;font-size:32px;font-weight:bold;letter-spacing:8px">${escapeHtml(opts.code)}</p>
      <p style="margin:0;font-size:13px;line-height:20px;color:#5b5f7a">It expires in ${opts.minutes} minutes. If you didn't ask to reset your password, ignore this email: your password stays the same.</p>
    </td></tr>
  </table>
</body></html>`;
  return { subject, html, text };
}
