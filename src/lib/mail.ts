import nodemailer, { type Transporter } from 'nodemailer';
import { env } from '../env.js';

// Email through SMTP (SMTP_* and MAIL_FROM in env.ts). Optional, like texts
// (lib/sms.ts): unset, nothing is sent. Never throws — an email that can't go
// out must not stop the thing that triggered it.

export const mailConfigured = () => Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS && env.MAIL_FROM);

let transport: Transporter | null = null;
function transporter(): Transporter {
  transport ??= nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    // 465 is TLS from the first byte; the other ports upgrade with STARTTLS,
    // which is required — never send the login or a message unencrypted.
    secure: env.SMTP_PORT === 465,
    requireTLS: env.SMTP_PORT !== 465,
    auth: { user: env.SMTP_USER!, pass: env.SMTP_PASS! },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  return transport;
}

export interface Email {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export async function sendEmail(email: Email): Promise<{ sent: boolean; reason?: string }> {
  if (!mailConfigured()) return { sent: false, reason: 'Email isn’t set up' };
  try {
    await transporter().sendMail({ from: env.MAIL_FROM, ...email });
    return { sent: true };
  } catch (err) {
    console.error('[mail] Couldn’t send an email:', (err as Error).message);
    return { sent: false, reason: 'The email server refused it or couldn’t be reached' };
  }
}

/** Text made safe to put inside HTML. */
export const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
