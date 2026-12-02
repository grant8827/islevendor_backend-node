import { env } from '../env.js';

// Text messages through Twilio's REST API. Optional: without TWILIO_* set,
// nothing is sent and callers carry on (the delivery code still shows on the
// customer's order page). Never throws — a text that can't go out must not
// stop a pickup.

export const smsConfigured = () => Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM);

/**
 * A phone number as Twilio wants it. Jamaican numbers are usually stored as
 * ten digits (876… or 658…) or seven local digits; both get +1 876.
 * Returns null for anything that doesn't look like a phone number.
 */
export function toE164(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const trimmed = phone.trim();
  const digits = trimmed.replace(/\D/g, '');
  if (trimmed.startsWith('+') && digits.length >= 10 && digits.length <= 15) return `+${digits}`;
  if (digits.length === 7) return `+1876${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return null;
}

export async function sendSms(to: string | null | undefined, body: string): Promise<{ sent: boolean; reason?: string }> {
  if (!smsConfigured()) return { sent: false, reason: 'Text messages aren’t set up' };
  const number = toE164(to);
  if (!number) return { sent: false, reason: 'No usable phone number' };
  try {
    const res = await fetch(`${env.TWILIO_API_BASE}/2010-04-01/Accounts/${encodeURIComponent(env.TWILIO_ACCOUNT_SID!)}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ To: number, From: env.TWILIO_FROM!, Body: body }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      console.error(`[sms] Twilio refused a text (${res.status}): ${detail.slice(0, 200)}`);
      return { sent: false, reason: `The text provider refused it (${res.status})` };
    }
    return { sent: true };
  } catch (err) {
    console.error('[sms] Couldn’t reach Twilio:', (err as Error).message);
    return { sent: false, reason: 'The text provider couldn’t be reached' };
  }
}
