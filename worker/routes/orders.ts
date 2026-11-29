import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { CreateOrderSchema } from '../../src/shared/schemas';
import { getBuyer, getNow, getSession } from '../context';
import type { AppEnv } from '../env';
import { safeEqual } from '../lib/crypto';
import { fail } from '../lib/errors';
import { log } from '../lib/logger';
import { parseBody } from '../lib/validate';
import { notifyOrder } from '../services/notify';
import { createOrder, loadOrder, markPaid, recordPaymentFailure } from '../services/orders';
import { createProviderOrder, publicKeyId, verifyCheckoutSignature, verifyWebhookSignature } from '../services/razorpay';
import { rateLimit } from '../services/rateLimit';

const ipOf = (c: Context<AppEnv>): string => c.req.header('cf-connecting-ip') ?? 'unknown';
const CodeSchema = z.object({ publicCode: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{8}$/, 'Invalid order code') });
const VerifySchema = CodeSchema.extend({
  razorpayOrderId: z.string().min(5).max(64),
  razorpayPaymentId: z.string().min(5).max(64),
  razorpaySignature: z.string().min(10).max(200),
});

interface RzpEvent {
  event?: string;
  payload?: { payment?: { entity?: { id?: string; order_id?: string; amount?: number; status?: string; error_description?: string } } };
}

/** Mail history and delivery flags are for the owner only. */
const pub = <T extends { emailLog: unknown[]; emailFailedFlag: boolean }>(o: T): T => ({ ...o, emailLog: [], emailFailedFlag: false });

export const orderRoutes = new Hono<AppEnv>()
  .post('/orders', async (c) => {
    const key = c.req.header('idempotency-key') ?? '';
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(key)) throw fail('VALIDATION', 'A valid Idempotency-Key header is required.', 'Idempotency-Key');
    const body = await parseBody(c, CreateOrderSchema);
    const session = getSession(c);
    const { order, created } = await createOrder(c.env, c.get('deps'), { body, idempotencyKey: key, ip: ipOf(c), buyer: session.buyer, approvedWholesale: getBuyer(c).approvedWholesale });
    if (created && order.paymentMethod === 'cod') await notifyOrder(c.env, c.get('deps'), order, 'order_placed');
    c.header('cache-control', 'no-store');
    return c.json(pub(order), created ? 201 : 200);
  })
  .get('/orders/:code', async (c) => {
    const code = c.req.param('code').toUpperCase();
    const last4 = (c.req.query('last4') ?? '').trim();
    const now = getNow(c);
    await rateLimit(c.env.DB, `track:ip:${ipOf(c)}`, 20, 900, now);
    await rateLimit(c.env.DB, `track:code:${code}`, 10, 900, now);
    const order = /^\d{4}$/.test(last4) ? await loadOrder(c.env.DB, 'public_code = ?', code) : null;
    if (!order || !order.phone.endsWith(last4)) throw fail('NOT_FOUND', 'Order not found, or the phone digits do not match.');
    c.header('cache-control', 'no-store');
    return c.json(pub(order));
  })
  .get('/orders/:code/invoice', async (c) => {
    const code = c.req.param('code').toUpperCase();
    const token = c.req.query('t') ?? '';
    await rateLimit(c.env.DB, `invoice:ip:${ipOf(c)}`, 30, 900, getNow(c));
    const order = await loadOrder(c.env.DB, 'public_code = ?', code);
    if (!order || !token || !safeEqual(order.invoiceToken, token)) throw fail('FORBIDDEN', 'This invoice link is not valid.');
    c.header('cache-control', 'no-store');
    return c.json(pub(order));
  })
  .post('/payments/razorpay/order', async (c) => {
    const { publicCode } = await parseBody(c, CodeSchema);
    await rateLimit(c.env.DB, `rzp:ip:${ipOf(c)}`, 30, 900, getNow(c));
    const order = await loadOrder(c.env.DB, 'public_code = ?', publicCode);
    if (!order || order.paymentMethod !== 'razorpay') throw fail('NOT_FOUND', 'Order not found.');
    if (order.status !== 'pending_payment') throw fail('VALIDATION', 'This order is not awaiting payment.');
    if (order.payBy && order.payBy <= getNow(c).toISOString()) throw fail('VALIDATION', 'The payment window for this order has ended. Please place the order again.');
    let rzpId = order.razorpayOrderId;
    if (!rzpId) {
      rzpId = await createProviderOrder(c.env, c.get('deps').fetch, { amountPaise: order.total, receipt: order.publicCode });
      await c.env.DB.prepare('UPDATE orders SET razorpay_order_id = ? WHERE id = ? AND razorpay_order_id IS NULL').bind(rzpId, order.id).run();
    }
    c.header('cache-control', 'no-store');
    return c.json({ razorpayOrderId: rzpId, amountPaise: order.total, keyId: publicKeyId(c.env) });
  })
  .post('/payments/razorpay/verify', async (c) => {
    const b = await parseBody(c, VerifySchema);
    await rateLimit(c.env.DB, `rzpv:ip:${ipOf(c)}`, 30, 900, getNow(c));
    const order = await loadOrder(c.env.DB, 'public_code = ?', b.publicCode);
    if (!order || order.razorpayOrderId !== b.razorpayOrderId) throw fail('NOT_FOUND', 'Order not found.');
    if (!(await verifyCheckoutSignature(c.env, b.razorpayOrderId, b.razorpayPaymentId, b.razorpaySignature))) throw fail('PAYMENT_FAILED', 'We could not verify this payment.');
    // The signature proves Razorpay took a payment on the order we created for exactly this amount; the webhook re-checks the amount.
    await markPaid(c.env, c.get('deps'), { orderId: order.id, razorpayOrderId: b.razorpayOrderId, paymentId: b.razorpayPaymentId, amountPaise: null });
    c.header('cache-control', 'no-store');
    return c.json({ ok: true, order: pub((await loadOrder(c.env.DB, 'id = ?', order.id))!) });
  })
  .post('/webhooks/razorpay', async (c) => {
    const raw = await c.req.text();
    const sig = c.req.header('x-razorpay-signature') ?? '';
    if (!sig || !(await verifyWebhookSignature(c.env, raw, sig))) throw fail('UNAUTHENTICATED', 'Bad signature.');
    const eventId = c.req.header('x-razorpay-event-id') ?? '';
    if (!eventId) throw fail('VALIDATION', 'Missing event id.');
    let ev: RzpEvent;
    try { ev = JSON.parse(raw) as RzpEvent; } catch { throw fail('VALIDATION', 'Body must be JSON.'); }
    const now = getNow(c);
    const db = c.env.DB;

    // Insert the event id first. If it is already there and finished, this is a repeat delivery. If it is there but unfinished, a past attempt failed: do the work again.
    await db.prepare('INSERT OR IGNORE INTO webhook_events (event_id, provider, event_type, received_at) VALUES (?, ?, ?, ?)').bind(eventId, 'razorpay', ev.event ?? 'unknown', now.toISOString()).run();
    const seen = await db.prepare('SELECT processed_at FROM webhook_events WHERE event_id = ?').bind(eventId).first<{ processed_at: string | null }>();
    if (seen?.processed_at) return c.json({ ok: true, duplicate: true });

    const p = ev.payload?.payment?.entity;
    if (p?.id && p.order_id && (ev.event === 'payment.captured' || ev.event === 'order.paid' || ev.event === 'payment.failed')) {
      const order = await db.prepare('SELECT id FROM orders WHERE razorpay_order_id = ?').bind(p.order_id).first<{ id: string }>();
      if (!order) log('warn', 'webhook for unknown order', { requestId: c.get('requestId'), eventId });
      else if (ev.event === 'payment.failed') await recordPaymentFailure(c.env, c.get('deps'), { orderId: order.id, razorpayOrderId: p.order_id, paymentId: p.id, reason: p.error_description ?? 'Payment failed' });
      else await markPaid(c.env, c.get('deps'), { orderId: order.id, razorpayOrderId: p.order_id, paymentId: p.id, amountPaise: typeof p.amount === 'number' ? p.amount : -1 });
    }
    await db.prepare('UPDATE webhook_events SET processed_at = ? WHERE event_id = ?').bind(now.toISOString(), eventId).run();
    return c.json({ ok: true });
  });
