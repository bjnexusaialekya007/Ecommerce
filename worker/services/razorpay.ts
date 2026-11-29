import { fail } from '../lib/errors';
import { hmacHex, randomToken, safeEqual } from '../lib/crypto';
import type { Env } from '../env';
import type { FetchFn } from './turnstile';

const LOCAL_KEY_SECRET = 'local-razorpay-key-secret';
const LOCAL_WEBHOOK_SECRET = 'local-razorpay-webhook-secret';

const configured = (env: Env): boolean => Boolean(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET);

export function keySecret(env: Env): string {
  if (env.RAZORPAY_KEY_SECRET) return env.RAZORPAY_KEY_SECRET;
  if (env.ENVIRONMENT === 'local') return LOCAL_KEY_SECRET;
  throw fail('SERVER', 'Payments are not configured.');
}
export function webhookSecret(env: Env): string {
  if (env.RAZORPAY_WEBHOOK_SECRET) return env.RAZORPAY_WEBHOOK_SECRET;
  if (env.ENVIRONMENT === 'local') return LOCAL_WEBHOOK_SECRET;
  throw fail('SERVER', 'Payments are not configured.');
}
export const publicKeyId = (env: Env): string => env.RAZORPAY_KEY_ID ?? (env.ENVIRONMENT === 'local' ? 'rzp_test_local' : '');

/** Create the Razorpay order for an amount we computed. Locally without keys it returns a fake id so the flow can be exercised. */
export async function createProviderOrder(env: Env, fetchFn: FetchFn, input: { amountPaise: number; receipt: string }): Promise<string> {
  if (!configured(env)) {
    if (env.ENVIRONMENT === 'local') return `order_local_${randomToken(9)}`;
    throw fail('SERVER', 'Payments are not configured.');
  }
  let res: Response;
  try {
    res = await fetchFn('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: { authorization: `Basic ${btoa(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: input.amountPaise, currency: 'INR', receipt: input.receipt }),
    });
  } catch {
    throw fail('SERVER', 'Could not reach the payment provider. Please try again.');
  }
  const j = (await res.json().catch(() => ({}))) as { id?: string };
  if (!res.ok || !j.id) throw fail('SERVER', 'Could not start the payment. Please try again.');
  return j.id;
}

/** Checkout callback signature: HMAC-SHA256(key_secret, "order_id|payment_id"). */
export async function verifyCheckoutSignature(env: Env, orderId: string, paymentId: string, signature: string): Promise<boolean> {
  return safeEqual(await hmacHex(keySecret(env), `${orderId}|${paymentId}`), signature.trim().toLowerCase());
}
/** Webhook signature: HMAC-SHA256(webhook_secret, raw request body). */
export async function verifyWebhookSignature(env: Env, rawBody: string, signature: string): Promise<boolean> {
  return safeEqual(await hmacHex(webhookSecret(env), rawBody), signature.trim().toLowerCase());
}
