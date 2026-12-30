import 'dotenv/config';
import { z } from 'zod';

const booleanFromEnv = z
  .enum(['true', 'false'])
  .default('false')
  .transform((value) => value === 'true');

// An empty variable means "not set" — so a blank entry in a hosting
// dashboard behaves the same as a missing one.
const optionalString = <T extends z.ZodTypeAny>(schema: T) => z.preprocess((v) => (v === '' ? undefined : v), schema.optional());

const envSchema = z.object({
  PORT: z.coerce.number().default(5000),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  DATABASE_URL: z.string().url(),
  DATABASE_ENVIRONMENT: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  ALLOW_REMOTE_DATABASE: booleanFromEnv,
  REDIS_URL: z.string(),
  JWT_SECRET: z.string().min(1, 'JWT_SECRET is required'),
  JWT_EXPIRES_IN: z.string().default('1d'),
  WIPAY_ACCOUNT_NUMBER: z.string().optional(),
  WIPAY_API_KEY: z.string().optional(),
  // WiPay calls its live environment "live"; "production" is accepted too.
  WIPAY_ENV: z
    .enum(['sandbox', 'live', 'production'])
    .default('sandbox')
    .transform((value) => (value === 'production' ? 'live' : value)),
  // Customer payments through WiPay's hosted checkout (modules/payments).
  // While off, checkout still places orders but no payment is started or
  // credited. Named for the callback it originally guarded.
  ENABLE_WIPAY_WEBHOOKS: booleanFromEnv,
  // e.g. https://jm.wipayfinancial.com/plugins/payments/request (live) or
  // https://jmsb.wipayfinancial.com/plugins/payments/request (sandbox).
  WIPAY_PAYMENT_URL: optionalString(z.string().url()),
  // Where WiPay sends the customer back: this API's /api/webhooks/wipay.
  WIPAY_RESPONSE_URL: optionalString(z.string().url()),
  WIPAY_COUNTRY_CODE: z.string().regex(/^[A-Z]{2}$/).default('JM'),
  WIPAY_CURRENCY: z.string().regex(/^[A-Z]{3}$/).default('JMD'),
  WIPAY_FEE_STRUCTURE: z.enum(['merchant_absorb', 'customer_pay', 'split']).default('merchant_absorb'),
  WIPAY_ORIGIN: z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/).default('IsleVendor'),
  // Signing secret for WiPay's Payments API webhook (payment.* events), if
  // one is registered. Optional — the customer's return already confirms a
  // payment; this catches the ones whose browser never came back.
  WIPAY_WEBHOOK_SECRET: optionalString(z.string()),
  // The marketplace website, where a customer lands after paying.
  PUBLIC_WEB_URL: optionalString(z.string().url()),
  ENABLE_WITHDRAWALS: booleanFromEnv,
  ENABLE_INTERNAL_REFUNDS: booleanFromEnv,
  ENABLE_ESCROW_RELEASE: booleanFromEnv,
  SERVE_PUBLIC_UPLOADS: booleanFromEnv,
  // Folder for uploaded files. On a host that rebuilds the disk on every
  // deploy (Railway) this must be a permanent volume's mount path, or
  // uploads are lost. Unset: uploads/ and private-kyc/ in this project.
  STORAGE_DIR: optionalString(z.string().startsWith('/')),
  // Encrypts bank account and ID numbers at rest (lib/crypto.ts): 32 random
  // bytes, base64. Without it, payout details can't be saved.
  PAYOUT_DATA_KEY: optionalString(
    z.string().refine((v) => Buffer.from(v, 'base64').length === 32, 'PAYOUT_DATA_KEY must be 32 bytes, base64-encoded'),
  ),
  // Automated payouts through WiPay's withdrawal API (lib/wipayPayouts.ts).
  // Off by default; manual payouts work either way.
  ENABLE_AUTOMATED_PAYOUTS: booleanFromEnv,
  // Text messages through Twilio (lib/sms.ts) — the customer's delivery
  // code. Unset: no texts; the code shows on the customer's order page.
  TWILIO_ACCOUNT_SID: optionalString(z.string()),
  TWILIO_AUTH_TOKEN: optionalString(z.string()),
  // The number or messaging-service sender texts come from, e.g. +18765550000.
  TWILIO_FROM: optionalString(z.string()),
  TWILIO_API_BASE: z.string().url().default('https://api.twilio.com'),
  // e.g. https://jmsb.wipayfinancial.com/wapi (sandbox) or https://jm.wipayfinancial.com/wapi (live)
  WIPAY_PAYOUT_API_URL: optionalString(z.string().url()),
  WIPAY_PAYOUT_API_KEY: optionalString(z.string()),
  WIPAY_PAYOUT_WEBHOOK_SECRET: optionalString(z.string()),
  // Must be set to true, deliberately, before automated payouts may use
  // WiPay's live API — only once WiPay has confirmed IsleVendor's account is
  // authorised for sub_banked withdrawals.
  WIPAY_PAYOUTS_LIVE_AUTHORIZED: booleanFromEnv,
  // Who takes customer card payments for new checkouts: this backend
  // (`node`, the default) or the IsleVendor Pay service (`islevendor-pay`,
  // the Java service in islevendor-pay/). Payments already started finish
  // with whichever started them.
  PAYMENTS_PROVIDER: z.enum(['node', 'islevendor-pay']).default('node'),
  // IsleVendor Pay on the private network, e.g. http://islevendor-pay.railway.internal:8081
  ISLEVENDOR_PAY_INTERNAL_URL: optionalString(z.string().url()),
  // Shared secret between this backend and IsleVendor Pay, both directions.
  // While set, IsleVendor Pay can report payment outcomes here.
  ISLEVENDOR_PAY_SERVICE_TOKEN: optionalString(z.string().min(32, 'ISLEVENDOR_PAY_SERVICE_TOKEN must be at least 32 characters')),
  // Email through an SMTP server (lib/mail.ts), e.g. Mailtrap's
  // live.smtp.mailtrap.io. Unset: no emails are sent and nothing else stops.
  SMTP_HOST: optionalString(z.string()),
  // 587 / 2525 / 25 use STARTTLS; 465 is TLS from the start. TLS is required either way.
  SMTP_PORT: z.coerce.number().int().default(587),
  SMTP_USER: optionalString(z.string()),
  SMTP_PASS: optionalString(z.string()),
  // Who emails come from, on a domain the mail provider has verified,
  // e.g. "IsleDash <no-reply@islevendor.com>".
  MAIL_FROM: optionalString(z.string()),
  AI_SERVICE_URL: z.string().default('http://localhost:8001'),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('❌ Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  throw new Error('Invalid environment configuration — check backend-node/.env against .env.example');
}

const candidate = parsed.data;
const databaseUrl = new URL(candidate.DATABASE_URL);
const localDatabaseHosts = new Set(['localhost', '127.0.0.1', '::1']);
const isRemoteDatabase = !localDatabaseHosts.has(databaseUrl.hostname);
const safetyErrors: string[] = [];

if (candidate.NODE_ENV !== 'production' && candidate.DATABASE_ENVIRONMENT === 'production') {
  safetyErrors.push('non-production processes may not use a production database');
}
if (candidate.NODE_ENV === 'production' && candidate.DATABASE_ENVIRONMENT !== 'production') {
  safetyErrors.push('production processes must declare DATABASE_ENVIRONMENT=production');
}
if (candidate.NODE_ENV !== 'production' && isRemoteDatabase && !candidate.ALLOW_REMOTE_DATABASE) {
  safetyErrors.push('remote databases are blocked outside production; use local Postgres or explicitly allow isolated staging');
}
if (candidate.WIPAY_ENV === 'live' && candidate.NODE_ENV !== 'production') {
  safetyErrors.push('WIPAY_ENV=live is forbidden outside NODE_ENV=production');
}
if (candidate.ENABLE_AUTOMATED_PAYOUTS) {
  if (!candidate.WIPAY_PAYOUT_API_URL || !candidate.WIPAY_PAYOUT_API_KEY || !candidate.WIPAY_PAYOUT_WEBHOOK_SECRET || !candidate.PAYOUT_DATA_KEY) {
    safetyErrors.push('automated payouts require WIPAY_PAYOUT_API_URL, WIPAY_PAYOUT_API_KEY, WIPAY_PAYOUT_WEBHOOK_SECRET and PAYOUT_DATA_KEY');
  }
  const liveHost = candidate.WIPAY_PAYOUT_API_URL && !new URL(candidate.WIPAY_PAYOUT_API_URL).hostname.includes('sb.');
  if (liveHost && !candidate.WIPAY_PAYOUTS_LIVE_AUTHORIZED) {
    safetyErrors.push("automated payouts against WiPay's live API need WIPAY_PAYOUTS_LIVE_AUTHORIZED=true, set only after WiPay confirms the account is authorised");
  }
  if (liveHost && candidate.NODE_ENV !== 'production') {
    safetyErrors.push("WiPay's live payout API is forbidden outside NODE_ENV=production");
  }
}
if (candidate.ENABLE_WIPAY_WEBHOOKS && candidate.WIPAY_ENV === 'live' && (!candidate.WIPAY_ACCOUNT_NUMBER || !candidate.WIPAY_API_KEY)) {
  safetyErrors.push('live WiPay payments require WIPAY_ACCOUNT_NUMBER and WIPAY_API_KEY');
}
if (candidate.WIPAY_PAYMENT_URL && new URL(candidate.WIPAY_PAYMENT_URL).hostname.endsWith('wipayfinancial.com')) {
  const sandboxHost = new URL(candidate.WIPAY_PAYMENT_URL).hostname.includes('sb.');
  if (sandboxHost !== (candidate.WIPAY_ENV === 'sandbox')) {
    safetyErrors.push(`WIPAY_PAYMENT_URL is WiPay's ${sandboxHost ? 'sandbox' : 'live'} address but WIPAY_ENV is ${candidate.WIPAY_ENV}`);
  }
}

if (candidate.PAYMENTS_PROVIDER === 'islevendor-pay' && (!candidate.ISLEVENDOR_PAY_INTERNAL_URL || !candidate.ISLEVENDOR_PAY_SERVICE_TOKEN)) {
  safetyErrors.push('PAYMENTS_PROVIDER=islevendor-pay requires ISLEVENDOR_PAY_INTERNAL_URL and ISLEVENDOR_PAY_SERVICE_TOKEN');
}

if (candidate.SMTP_HOST && (!candidate.SMTP_USER || !candidate.SMTP_PASS || !candidate.MAIL_FROM)) {
  safetyErrors.push('SMTP_HOST is set, so SMTP_USER, SMTP_PASS and MAIL_FROM are needed too');
}

if (safetyErrors.length > 0) {
  console.error('❌ Unsafe environment configuration:', safetyErrors);
  throw new Error('Unsafe environment configuration — startup stopped before connecting to dependencies');
}

export const env = candidate;

/**
 * The websites allowed to call this API from a browser: CORS_ORIGIN as a
 * comma-separated list (e.g. the Railway address and islevendor.com while
 * both are in use). The first one is the default place to send customers.
 */
export const corsOrigins = candidate.CORS_ORIGIN.split(',')
  .map((origin) => origin.trim().replace(/\/$/, ''))
  .filter(Boolean);
