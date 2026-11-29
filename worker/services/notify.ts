import { clientConfig } from '../../src/config/client.config';
import { formatINR } from '../../src/shared/money';
import type { Deps } from '../context';
import type { Env } from '../env';
import { randomToken } from '../lib/crypto';
import { log } from '../lib/logger';
import type { OrderRecord } from '../../src/api/client';

export type OrderMailEvent = 'order_placed' | 'payment_received' | 'dispatched' | 'delivered' | 'cancelled' | 'refund_issued' | 'owner_alert';
export type MailEvent = OrderMailEvent | 'wholesale_approved' | 'wholesale_rejected';
export const MAX_ATTEMPTS = 3;

const brand = () => clientConfig.brand.name;
const site = () => clientConfig.seo.siteUrl.replace(/\/+$/, '');
const statusUrl = (o: OrderRecord) => `${site()}/order/${o.publicCode}`;
const invoiceUrl = (o: OrderRecord) => `${site()}/invoice/${o.publicCode}?t=${o.invoiceToken}`;
const lines = (o: OrderRecord) => o.items.map((i) => `  ${i.qty} x ${i.name}${i.packLabel ? ` (${i.packLabel})` : ''}  ${formatINR(i.lineTotal)}`).join('\n');
const sign = `\n\n${brand()}`;

/** Plain-text mail for an order event. Built from the order as it is now, so a retry never sends stale facts. */
export function buildOrderMail(event: OrderMailEvent, o: OrderRecord): { subject: string; text: string } {
  const hi = `Hello ${o.customerName},\n\n`;
  const tail = `\n\nTrack your order: ${statusUrl(o)}`;
  switch (event) {
    case 'order_placed':
      return { subject: `Order ${o.publicCode} placed`, text: `${hi}Thank you. Your order ${o.publicCode} is placed (pay on delivery).\n\n${lines(o)}\n\nTotal: ${formatINR(o.total)}${o.dispatchBy ? `\nExpected dispatch: ${o.dispatchBy}` : ''}${tail}${o.invoiceNo ? `\nInvoice: ${invoiceUrl(o)}` : ''}${sign}` };
    case 'payment_received':
      return { subject: `Payment received for order ${o.publicCode}`, text: `${hi}We have received your payment of ${formatINR(o.total)} for order ${o.publicCode}.\n\n${lines(o)}${o.dispatchBy ? `\n\nExpected dispatch: ${o.dispatchBy}` : ''}${tail}${o.invoiceNo ? `\nInvoice ${o.invoiceNo}: ${invoiceUrl(o)}` : ''}${sign}` };
    case 'dispatched':
      return { subject: `Order ${o.publicCode} is on its way`, text: `${hi}Your order ${o.publicCode} has been dispatched.${o.courierName ? `\nCourier: ${o.courierName}` : ''}${o.trackingId ? `\nTracking ID: ${o.trackingId}` : ''}${o.trackingUrl ? `\nTrack: ${o.trackingUrl}` : ''}${tail}${sign}` };
    case 'delivered':
      return { subject: `Order ${o.publicCode} delivered`, text: `${hi}Your order ${o.publicCode} is marked delivered. We hope you enjoy it.${o.invoiceNo ? `\nInvoice: ${invoiceUrl(o)}` : ''}${sign}` };
    case 'cancelled':
      return { subject: `Order ${o.publicCode} cancelled`, text: `${hi}Your order ${o.publicCode} has been cancelled. If you paid online, any refund is processed by us separately; reply to this email or contact us if you have questions.${sign}` };
    case 'refund_issued':
      return { subject: `Refund for order ${o.publicCode}`, text: `${hi}A refund of ${formatINR(o.total)} for order ${o.publicCode} has been issued. Banks usually take 5-7 working days to show it.${sign}` };
    case 'owner_alert':
      return { subject: `New order ${o.publicCode} - ${formatINR(o.total)}`, text: `New ${o.paymentMethod === 'cod' ? 'COD' : 'paid'} ${o.buyerType} order ${o.publicCode} from ${o.customerName} (${o.phone}).\n\n${lines(o)}\n\nTotal: ${formatINR(o.total)}\nDeliver to: ${o.addressSummary}${o.dispatchBy ? `\nDispatch by: ${o.dispatchBy}` : ''}` };
  }
}

async function logRow(db: D1Database, r: { orderId: string | null; event: string; to: string; subject: string; status: 'sent' | 'failed'; attempt: number; error: string | null; at: string }): Promise<void> {
  await db.prepare('INSERT INTO email_log (id, order_id, event, to_email, subject, status, attempt, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(`eml_${randomToken(9)}`, r.orderId, r.event, r.to, r.subject.slice(0, 200), r.status, r.attempt, r.error, r.at).run();
}

/** Send one mail and record the outcome. Never throws: a mail problem must not undo a payment or a status change. */
export async function sendLogged(env: Env, deps: Deps, a: { orderId: string | null; event: MailEvent; to: string; subject: string; text: string; attempt?: number }): Promise<boolean> {
  const at = deps.now().toISOString();
  const attempt = a.attempt ?? 1;
  try {
    await deps.sendEmail(env, { to: a.to, subject: a.subject, text: a.text });
    await logRow(env.DB, { orderId: a.orderId, event: a.event, to: a.to, subject: a.subject, status: 'sent', attempt, error: null, at });
    return true;
  } catch (err) {
    const msg = (err instanceof Error ? err.message : 'send failed').slice(0, 200);
    log('warn', 'email failed', { event: a.event, attempt });
    try { await logRow(env.DB, { orderId: a.orderId, event: a.event, to: a.to, subject: a.subject, status: 'failed', attempt, error: msg, at }); } catch { /* logging must not throw either */ }
    return false;
  }
}

/** Keep orders.email_failed_flag true exactly while some event has failed and not been sent since. */
export async function refreshFailedFlag(db: D1Database, orderId: string): Promise<void> {
  await db.prepare(`UPDATE orders SET email_failed_flag = CASE WHEN EXISTS (SELECT 1 FROM email_log f WHERE f.order_id = ?1 AND f.status = 'failed' AND NOT EXISTS (SELECT 1 FROM email_log s WHERE s.order_id = f.order_id AND s.event = f.event AND s.to_email = f.to_email AND s.status = 'sent')) THEN 1 ELSE 0 END WHERE id = ?1`).bind(orderId).run();
}

const ownerTo = () => clientConfig.adminAllowlist[0] ?? '';

/**
 * Tell the customer (if they gave an email) and the owner. Call only from the one code path that won the change
 * (payment gate, status gate), so a repeat webhook or double click cannot send twice.
 */
export async function notifyOrder(env: Env, deps: Deps, order: OrderRecord, event: OrderMailEvent): Promise<void> {
  try {
    if (order.email) {
      const m = buildOrderMail(event, order);
      await sendLogged(env, deps, { orderId: order.id, event, to: order.email, ...m });
    }
    if (event === 'order_placed' || event === 'payment_received') {
      const m = buildOrderMail('owner_alert', order);
      if (ownerTo()) await sendLogged(env, deps, { orderId: order.id, event: 'owner_alert', to: ownerTo(), ...m });
    }
    await refreshFailedFlag(env.DB, order.id);
  } catch (err) {
    log('error', 'notifyOrder failed', { error: err instanceof Error ? err.message : 'unknown' });
  }
}

export async function notifyBuyer(env: Env, deps: Deps, b: { email: string; name: string; reason?: string }, event: 'wholesale_approved' | 'wholesale_rejected'): Promise<void> {
  if (!b.email) return;
  const subject = event === 'wholesale_approved' ? `Your wholesale account is approved` : `About your wholesale application`;
  const text = event === 'wholesale_approved'
    ? `Hello ${b.name},\n\nYour wholesale account is approved. Sign in with this email to see wholesale prices and order in bulk: ${site()}/wholesale/login${sign}`
    : `Hello ${b.name},\n\nWe could not approve your wholesale application${b.reason ? `: ${b.reason}` : '.'}\nYou can reply to this email or contact us to fix it and apply again.${sign}`;
  await sendLogged(env, deps, { orderId: null, event, to: b.email, subject, text });
}

/** Resend mails that failed (fewer than MAX_ATTEMPTS tries, nothing sent since). One order if given, else the newest few (cron). */
export async function retryFailedEmails(env: Env, deps: Deps, load: (id: string) => Promise<OrderRecord | null>, opts: { orderId?: string; limit?: number } = {}): Promise<number> {
  const db = env.DB;
  const rows = (await db.prepare(`SELECT f.order_id, f.event, f.to_email, MAX(f.attempt) AS attempt FROM email_log f
    WHERE f.status = 'failed' AND f.order_id IS NOT NULL AND (?1 IS NULL OR f.order_id = ?1)
      AND NOT EXISTS (SELECT 1 FROM email_log s WHERE s.order_id = f.order_id AND s.event = f.event AND s.to_email = f.to_email AND s.status = 'sent')
    GROUP BY f.order_id, f.event, f.to_email HAVING MAX(f.attempt) < ?2 ORDER BY MAX(f.created_at) DESC LIMIT ?3`)
    .bind(opts.orderId ?? null, opts.orderId ? Number.MAX_SAFE_INTEGER : MAX_ATTEMPTS, opts.limit ?? 10).all<{ order_id: string; event: OrderMailEvent; to_email: string; attempt: number }>()).results;
  let sent = 0;
  const touched = new Set<string>();
  for (const r of rows) {
    const order = await load(r.order_id);
    if (!order) continue;
    const m = buildOrderMail(r.event, order);
    if (await sendLogged(env, deps, { orderId: r.order_id, event: r.event, to: r.to_email, ...m, attempt: r.attempt + 1 })) sent++;
    touched.add(r.order_id);
  }
  for (const id of touched) await refreshFailedFlag(db, id);
  return sent;
}
