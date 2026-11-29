import type { Context } from 'hono';
import { assertOrderTransition, type OrderStatus } from '../../src/shared/status';
import { getNow } from '../context';
import { getDb } from '../db';
import type { AppEnv } from '../env';
import { randomToken } from '../lib/crypto';
import { fail } from '../lib/errors';
import { auditStmt } from './audit';
import { loadEffectiveConfig } from './config';
import { notifyOrder, type OrderMailEvent } from './notify';
import { loadOrder, markPaid } from './orders';

interface Head { id: string; public_code: string; status: OrderStatus; payment_status: string; coupon_code: string | null; razorpay_order_id: string | null; razorpay_payment_id: string | null; amount_mismatch_flag: number }
const head = async (c: Context<AppEnv>, id: string): Promise<Head> => {
  const o = await c.env.DB.prepare('SELECT id, public_code, status, payment_status, coupon_code, razorpay_order_id, razorpay_payment_id, amount_mismatch_flag FROM orders WHERE id = ?').bind(id).first<Head>();
  if (!o) throw fail('NOT_FOUND', 'Order not found.');
  return o;
};
const CHANGED = 'This order was changed by someone else a moment ago. Reload and try again.';

/**
 * Status change by the owner. One batch; the first statement is the audit row, inserted only while the order is
 * still in the status we read, and every other statement runs only if that row exists (so two owners clicking at once cannot both apply it).
 */
export async function transitionOrder(c: Context<AppEnv>, id: string, next: OrderStatus, reason?: string) {
  const o = await head(c, id);
  if (next === 'paid' || next === 'expired') throw fail('VALIDATION', 'Payment status is set by the payment provider. Use "Mark verified" for amount mismatches.', 'status');
  assertOrderTransition(o.status, next);
  const db = c.env.DB;
  const at = getNow(c).toISOString();
  const gate = `aud_${randomToken(9)}`;
  const g = 'EXISTS (SELECT 1 FROM audit_log WHERE id = ?)';
  const prev = o.status;
  const stmts: D1PreparedStatement[] = [
    db.prepare(`INSERT INTO audit_log (id, actor, action, entity, summary, request_id, created_at) SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM orders WHERE id = ? AND status = ?)`)
      .bind(gate, c.get('session').owner!.email, `order:${next}`, o.public_code, `${prev} -> ${next}${reason ? ` (${reason.slice(0, 200)})` : ''}`, c.get('requestId') ?? null, at, o.id, prev),
    db.prepare(`UPDATE orders SET status = ?, payment_status = CASE WHEN ? = 'refunded' THEN 'refunded' ELSE payment_status END, updated_at = ? WHERE id = ? AND ${g}`).bind(next, next, at, o.id, gate),
  ];
  const stockWasTaken = prev === 'paid' || prev === 'packed';
  if ((next === 'cancelled' || next === 'refunded') && stockWasTaken) {
    // goods never left: put the packs back on the shelf
    stmts.push(db.prepare(`UPDATE skus SET stock_qty = stock_qty + COALESCE((SELECT SUM(qty) FROM order_items WHERE order_id = ? AND sku_id = skus.id), 0) WHERE id IN (SELECT sku_id FROM order_items WHERE order_id = ?) AND ${g}`).bind(o.id, o.id, gate));
  }
  if (prev === 'pending_payment') stmts.push(db.prepare(`UPDATE reservations SET released_at = ? WHERE order_id = ? AND released_at IS NULL AND ${g}`).bind(at, o.id, gate));
  const couponBack = (next === 'cancelled' && (prev === 'pending_payment' || stockWasTaken)) || (next === 'refunded' && stockWasTaken);
  if (couponBack && o.coupon_code) stmts.push(db.prepare(`UPDATE coupons SET used_count = used_count - 1 WHERE code = ? AND used_count > 0 AND ${g}`).bind(o.coupon_code, gate));
  await db.batch(stmts);
  if (!(await db.prepare('SELECT 1 AS x FROM audit_log WHERE id = ?').bind(gate).first())) throw fail('VALIDATION', CHANGED);
  const updated = (await loadOrder(db, 'id = ?', o.id))!;
  const ev = MAIL_FOR[next];
  if (ev) await notifyOrder(c.env, c.get('deps'), updated, ev);
  return ev ? (await loadOrder(db, 'id = ?', o.id))! : updated;
}
const MAIL_FOR: Partial<Record<OrderStatus, OrderMailEvent>> = { delivered: 'delivered', cancelled: 'cancelled', refunded: 'refund_issued' };

export interface ShipInput { courierName: string; trackingId: string; trackingUrl?: string; weightG?: number }
export async function shipOrder(c: Context<AppEnv>, id: string, input: ShipInput) {
  const o = await head(c, id);
  assertOrderTransition(o.status, 'shipped');
  const db = c.env.DB;
  const mode = (await db.prepare('SELECT mode FROM orders WHERE id = ?').bind(id).first<{ mode: string }>())!.mode;
  const cfg = await loadEffectiveConfig(getDb(db));
  const awb = input.trackingId.trim();
  if (mode === 'courier' && cfg.shipping.trackingRequired && (!input.courierName.trim() || !awb)) throw fail('VALIDATION', 'Courier and tracking ID are required.', 'trackingId');
  let url: string | null = null;
  if (input.trackingUrl?.trim()) {
    if (!/^https:\/\/[^\s]+$/i.test(input.trackingUrl.trim())) throw fail('VALIDATION', 'Tracking link must start with https://', 'trackingUrl');
    url = input.trackingUrl.trim();
  } else if (awb) {
    const tpl = cfg.shipping.couriers.find((x) => x.name.toLowerCase() === input.courierName.trim().toLowerCase() || x.id === input.courierName.trim().toLowerCase())?.trackingUrlTemplate;
    if (tpl) url = tpl.replace('{awb}', encodeURIComponent(awb));
  }
  const at = getNow(c).toISOString();
  const gate = `aud_${randomToken(9)}`;
  await db.batch([
    db.prepare(`INSERT INTO audit_log (id, actor, action, entity, summary, request_id, created_at) SELECT ?, ?, 'order:shipped', ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM orders WHERE id = ? AND status = ?)`)
      .bind(gate, c.get('session').owner!.email, o.public_code, `${input.courierName.trim()} ${awb}`.trim(), c.get('requestId') ?? null, at, o.id, o.status),
    db.prepare("UPDATE orders SET status = 'shipped', courier_name = ?, tracking_id = ?, tracking_url = ?, ship_weight_g = COALESCE(?, ship_weight_g), updated_at = ? WHERE id = ? AND EXISTS (SELECT 1 FROM audit_log WHERE id = ?)")
      .bind(input.courierName.trim() || null, awb || null, url, input.weightG ?? null, at, o.id, gate),
  ]);
  if (!(await db.prepare('SELECT 1 AS x FROM audit_log WHERE id = ?').bind(gate).first())) throw fail('VALIDATION', CHANGED);
  await notifyOrder(c.env, c.get('deps'), (await loadOrder(db, 'id = ?', o.id))!, 'dispatched');
  return (await loadOrder(db, 'id = ?', o.id))!;
}

/** Owner confirms an amount mismatch (or a stray payment) is sorted out. If the order was never marked paid, it is paid now, with the same stock/invoice effects as a normal payment. */
export async function resolveMismatch(c: Context<AppEnv>, id: string) {
  const o = await head(c, id);
  if (!o.amount_mismatch_flag && o.payment_status !== 'amount_mismatch') throw fail('VALIDATION', 'This order has no payment problem to resolve.');
  const db = c.env.DB;
  if ((o.status === 'pending_payment' || o.status === 'expired') && o.razorpay_order_id && o.razorpay_payment_id) {
    await markPaid(c.env, c.get('deps'), { orderId: o.id, razorpayOrderId: o.razorpay_order_id, paymentId: o.razorpay_payment_id, amountPaise: null });
  }
  await db.batch([
    db.prepare('UPDATE orders SET amount_mismatch_flag = 0, updated_at = ? WHERE id = ?').bind(getNow(c).toISOString(), o.id),
    auditStmt(c, 'order:mismatch_resolved', o.public_code, 'Marked verified by owner'),
  ]);
  return (await loadOrder(db, 'id = ?', o.id))!;
}
