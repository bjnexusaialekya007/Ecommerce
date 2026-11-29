import { clientConfig } from '../../src/config/client.config';
import { getFinancialYearCode } from '../../src/shared/calendar';
import type { CreateOrderInput } from '../../src/shared/schemas';
import type { OrderRecord } from '../../src/api/client';
import type { CustomerRow, Deps } from '../context';
import { getDb } from '../db';
import type { Env } from '../env';
import { randomToken } from '../lib/crypto';
import { fail } from '../lib/errors';
import { insertStmt, type SqlRow } from '../lib/sql';
import { loadEffectiveConfig } from './config';
import { computeServerQuote } from './quote';
import { createProviderOrder } from './razorpay';
import { notifyOrder } from './notify';
import { rateLimit } from './rateLimit';
import { verifyTurnstile } from './turnstile';

export const HOLD_MS = 15 * 60_000; // how long unpaid stock is held
const CODE_CHARS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const newPublicCode = (): string => {
  const a = crypto.getRandomValues(new Uint8Array(8));
  return [...a].map((b) => CODE_CHARS[b % CODE_CHARS.length]).join('');
};

type Row = SqlRow;
const camel = (k: string): string => k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
const BOOLS = new Set(['isInterState', 'pricesInclusive', 'amountMismatchFlag', 'emailFailedFlag']);

// ---------- reading ----------
function assemble(r: Row, items: Row[], pays: Row[], mails: Row[]): OrderRecord {
  const o: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) o[camel(k)] = BOOLS.has(camel(k)) ? Boolean(v) : v;
  o.items = items.map((i) => {
    const x: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(i)) if (k !== 'id' && k !== 'order_id') x[camel(k)] = v;
    return x;
  });
  o.paymentAttempts = pays.map((p) => ({ at: p.created_at, status: p.status, note: p.note ?? '' }));
  // bodies are not stored (they are rebuilt from the order on retry); the log keeps who, what, when and the outcome
  o.emailLog = mails.map((m) => ({ id: m.id, event: m.event, channel: 'email', to: m.to_email, subject: m.subject, text: '', html: '', status: m.status, createdAt: m.created_at, orderCode: r.public_code, ...(m.error ? { error: m.error } : {}) }));
  return o as unknown as OrderRecord;
}

export async function loadOrder(db: D1Database, where: string, ...bind: unknown[]): Promise<OrderRecord | null> {
  const r = await db.prepare(`SELECT * FROM orders WHERE ${where}`).bind(...bind).first<Row>();
  if (!r) return null;
  const [items, pays, mails] = await Promise.all([
    db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY rowid').bind(r.id).all<Row>(),
    db.prepare('SELECT * FROM payments WHERE order_id = ? ORDER BY created_at, rowid').bind(r.id).all<Row>(),
    db.prepare('SELECT * FROM email_log WHERE order_id = ? ORDER BY created_at, rowid').bind(r.id).all<Row>(),
  ]);
  return assemble(r, items.results, pays.results, mails.results);
}

/** Newest first. Three queries in total however many orders, so the admin list stays cheap. */
export async function loadOrders(db: D1Database, where: string, bind: unknown[], limit: number): Promise<OrderRecord[]> {
  const rows = (await db.prepare(`SELECT * FROM orders WHERE ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`).bind(...bind, limit).all<Row>()).results;
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id as string);
  const marks = ids.map(() => '?').join(',');
  const [items, pays, mails] = await Promise.all([
    db.prepare(`SELECT * FROM order_items WHERE order_id IN (${marks}) ORDER BY rowid`).bind(...ids).all<Row>(),
    db.prepare(`SELECT * FROM payments WHERE order_id IN (${marks}) ORDER BY created_at, rowid`).bind(...ids).all<Row>(),
    db.prepare(`SELECT * FROM email_log WHERE order_id IN (${marks}) ORDER BY created_at, rowid`).bind(...ids).all<Row>(),
  ]);
  const by = (list: Row[]) => { const m = new Map<string, Row[]>(); for (const x of list) m.set(x.order_id as string, [...(m.get(x.order_id as string) ?? []), x]); return m; };
  const im = by(items.results), pm = by(pays.results), em = by(mails.results);
  return rows.map((r) => assemble(r, im.get(r.id as string) ?? [], pm.get(r.id as string) ?? [], em.get(r.id as string) ?? []));
}

// ---------- creating ----------
interface CreateArgs {
  body: CreateOrderInput;
  idempotencyKey: string;
  ip: string;
  buyer: CustomerRow | null;
  approvedWholesale: boolean;
}

export async function createOrder(env: Env, deps: Deps, a: CreateArgs): Promise<{ order: OrderRecord; created: boolean }> {
  const db = env.DB;
  const now = deps.now();
  const nowIso = now.toISOString();
  const { body } = a;

  await rateLimit(db, `order:ip:${a.ip}`, 10, 3600, now);
  await rateLimit(db, `order:phone:${body.phone}`, 5, 3600, now);

  const again = await loadOrder(db, 'idempotency_key = ?', a.idempotencyKey);
  if (again) return { order: again, created: false };

  await verifyTurnstile({ token: body.turnstileToken, secret: env.TURNSTILE_SECRET, ip: a.ip, environment: env.ENVIRONMENT, fetchFn: deps.fetch });

  const cfg = await loadEffectiveConfig(getDb(db));
  const quote = await computeServerQuote(db, now, a.approvedWholesale, { lines: body.lines, mode: body.mode, pincode: body.pincode, stateCode: body.stateCode, couponCode: body.couponCode, gstin: body.gstin });
  if (!quote.ok) {
    const e = quote.errors[0];
    throw fail(e?.code ?? 'VALIDATION', e?.message ?? 'This order cannot be placed.');
  }
  if (body.paymentMethod === 'cod') {
    if (!cfg.features.cod || !cfg.cod) throw fail('VALIDATION', 'Cash on Delivery is not available.', 'paymentMethod');
    if (quote.total > cfg.codMaxPaise) throw fail('VALIDATION', 'This order is above the Cash on Delivery limit.', 'paymentMethod');
  }
  if (body.mode !== 'pickup' && (body.addressLine1 ?? '').trim().length < 5) throw fail('VALIDATION', 'Please enter your delivery street address.', 'addressLine1');

  const cod = body.paymentMethod === 'cod';
  const holdUntil = new Date(now.getTime() + HOLD_MS).toISOString();
  const address = [body.addressLine1, body.addressLine2, body.landmark ? `Near ${body.landmark}` : '', body.pincode ? `Pincode ${body.pincode}` : ''].filter(Boolean).join(', ');

  for (let attempt = 0; attempt < 4; attempt++) {
    const orderId = `ord_${randomToken(9)}`;
    const publicCode = newPublicCode();
    const stmts: D1PreparedStatement[] = [
      insertStmt(db, 'orders', {
        id: orderId, public_code: publicCode, invoice_no: null, invoice_token: randomToken(18), idempotency_key: a.idempotencyKey,
        status: cod ? 'paid' : 'pending_payment', payment_status: cod ? 'cod_pending' : 'pending', payment_method: body.paymentMethod, mode: body.mode,
        buyer_type: a.approvedWholesale ? 'wholesale' : 'retail', customer_id: a.buyer?.id ?? null, customer_name: body.customerName, phone: body.phone, email: body.email ?? '',
        address_summary: body.mode === 'pickup' ? 'Store Pickup' : address, pincode: body.pincode ?? '', state_code: body.stateCode, gstin: (body.gstin ?? '').toUpperCase(), business_name: body.businessName ?? '',
        place_of_supply_state: quote.placeOfSupplyState, is_inter_state: quote.isInterState ? 1 : 0, prices_inclusive: quote.pricesInclusive ? 1 : 0,
        subtotal: quote.subtotal, discount: quote.discount, shipping: quote.shipping, cgst: quote.cgst, sgst: quote.sgst, igst: quote.igst, tax: quote.tax, total: quote.total,
        ship_weight_g: quote.shipWeightG, coupon_code: quote.appliedCoupon ?? null, dispatch_by: quote.dispatchBy, pay_by: cod ? '' : holdUntil, notes: body.notes ?? '',
        attribution_json: body.attribution ? JSON.stringify(body.attribution) : null, created_at: nowIso, updated_at: nowIso,
      }),
      ...quote.lines.map((l) => insertStmt(db, 'order_items', {
        id: `oi_${randomToken(9)}`, order_id: orderId, sku_id: l.skuId, sku_code: l.skuCode, name: l.name, pack_label: l.packLabel, hsn_code: l.hsnCode, gst_rate: l.gstRate,
        qty: l.qty, unit_paise: l.unitPaise, taxable_value: l.taxableValue, cgst: l.cgst, sgst: l.sgst, igst: l.igst, line_total: l.lineTotal,
      })),
    ];
    const first = stmts.length; // everything after this index is a guarded statement that must change exactly one row
    const heldNow = '(SELECT COALESCE(SUM(qty), 0) FROM reservations WHERE sku_id = ? AND released_at IS NULL AND expires_at > ?)';
    const guards: Array<{ kind: 'stock' | 'coupon'; skuId?: string; qty?: number }> = [];
    for (const l of quote.lines) {
      stmts.push(cod
        ? db.prepare(`UPDATE skus SET stock_qty = stock_qty - ? WHERE id = ? AND stock_qty - ${heldNow} >= ?`).bind(l.qty, l.skuId, l.skuId, nowIso, l.qty)
        : db.prepare(`INSERT INTO reservations (id, order_id, sku_id, qty, expires_at) SELECT ?, ?, ?, ?, ? WHERE (SELECT stock_qty FROM skus WHERE id = ?) - ${heldNow} >= ?`).bind(`res_${randomToken(9)}`, orderId, l.skuId, l.qty, holdUntil, l.skuId, l.skuId, nowIso, l.qty));
      guards.push({ kind: 'stock', skuId: l.skuId, qty: l.qty });
    }
    if (quote.appliedCoupon) {
      stmts.push(db.prepare('UPDATE coupons SET used_count = used_count + 1 WHERE code = ? AND active = 1 AND (max_uses IS NULL OR used_count < max_uses)').bind(quote.appliedCoupon));
      guards.push({ kind: 'coupon' });
    }

    let results: D1Result[];
    try {
      results = await db.batch(stmts);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (/UNIQUE/i.test(msg) && /idempotency_key/.test(msg)) {
        const raced = await loadOrder(db, 'idempotency_key = ?', a.idempotencyKey);
        if (raced) return { order: raced, created: false };
      }
      if (/UNIQUE/i.test(msg) && /public_code/.test(msg)) continue; // astronomically rare: pick another code
      throw err;
    }

    const failed = guards.findIndex((_, i) => results[first + i]?.meta.changes !== 1);
    if (failed >= 0) {
      await undoOrder(db, orderId, cod, guards.map((g, i) => ({ ...g, done: results[first + i]?.meta.changes === 1 })));
      throw guards[failed]!.kind === 'coupon' ? fail('COUPON_INVALID', 'That coupon has just reached its limit.') : fail('OUT_OF_STOCK', 'One or more packs just sold out. Please review your cart.');
    }

    if (cod) {
      await assignInvoiceNo(db, orderId, now, cfg.gstDisplay.invoicePrefix);
    } else {
      try {
        const rzpId = await createProviderOrder(env, deps.fetch, { amountPaise: quote.total, receipt: publicCode });
        await db.batch([
          db.prepare('UPDATE orders SET razorpay_order_id = ? WHERE id = ?').bind(rzpId, orderId),
          insertStmt(db, 'payments', { id: `pay_${randomToken(9)}`, order_id: orderId, provider: 'razorpay', status: 'created', amount_paise: quote.total, provider_order_id: rzpId, provider_payment_id: null, note: '', created_at: nowIso }),
        ]);
      } catch (err) {
        await undoOrder(db, orderId, false, guards.map((g) => ({ ...g, done: true })));
        throw err;
      }
    }
    return { order: (await loadOrder(db, 'id = ?', orderId))!, created: true };
  }
  throw fail('SERVER', 'Could not place the order. Please try again.');
}

/** Take back a just-created order that never got payment: give stock and coupon back, then delete it. */
async function undoOrder(db: D1Database, orderId: string, cod: boolean, guards: Array<{ kind: string; skuId?: string; qty?: number; done: boolean }>): Promise<void> {
  const s: D1PreparedStatement[] = [];
  for (const g of guards) {
    if (!g.done) continue;
    if (g.kind === 'stock' && cod) s.push(db.prepare('UPDATE skus SET stock_qty = stock_qty + ? WHERE id = ?').bind(g.qty, g.skuId));
    if (g.kind === 'coupon') s.push(db.prepare('UPDATE coupons SET used_count = used_count - 1 WHERE code = (SELECT coupon_code FROM orders WHERE id = ?) AND used_count > 0').bind(orderId));
  }
  s.push(
    db.prepare('DELETE FROM reservations WHERE order_id = ?').bind(orderId),
    db.prepare('DELETE FROM payments WHERE order_id = ?').bind(orderId),
    db.prepare('DELETE FROM order_items WHERE order_id = ?').bind(orderId),
    db.prepare('DELETE FROM orders WHERE id = ?').bind(orderId),
  );
  await db.batch(s);
}

async function assignInvoiceNo(db: D1Database, orderId: string, now: Date, prefix: string): Promise<void> {
  const fy = getFinancialYearCode(now);
  await db.batch([
    db.prepare('INSERT OR IGNORE INTO invoice_counters (fy, last_no) VALUES (?, 0)').bind(fy),
    db.prepare('UPDATE invoice_counters SET last_no = last_no + 1 WHERE fy = ?').bind(fy),
    db.prepare("UPDATE orders SET invoice_no = ? || '/' || ? || '/' || printf('%05d', (SELECT last_no FROM invoice_counters WHERE fy = ?)) WHERE id = ? AND invoice_no IS NULL").bind(prefix, fy, fy, orderId),
  ]);
}

// ---------- payment outcomes ----------
export type PaidOutcome = 'paid' | 'already' | 'mismatch' | 'orphan' | 'unknown';

/**
 * Mark an order paid exactly once, however many times verify and the webhook (and its retries) call this.
 * D1 has no interactive transactions, so the first statement of the batch is the gate: it inserts the payment row only
 * while the order is still unpaid, and every later statement runs only if that row exists. A concurrent or repeated call finds
 * the order already paid, inserts nothing, and all its other statements become no-ops.
 */
export async function markPaid(env: Env, deps: Deps, input: { orderId: string; razorpayOrderId: string; paymentId: string; amountPaise: number | null }): Promise<PaidOutcome> {
  const db = env.DB;
  const now = deps.now();
  const at = now.toISOString();
  const o = await db.prepare('SELECT id, status, payment_status, total, razorpay_payment_id, coupon_code FROM orders WHERE id = ?').bind(input.orderId).first<{ id: string; status: string; payment_status: string; total: number; razorpay_payment_id: string | null; coupon_code: string | null }>();
  if (!o) return 'unknown';
  if (o.payment_status === 'captured' && o.razorpay_payment_id === input.paymentId) return 'already';
  const payRow = (id: string, status: string, note: string) => `INSERT INTO payments (id, order_id, provider, status, amount_paise, provider_order_id, provider_payment_id, note, created_at) SELECT '${id}', ?, 'razorpay', '${status}', ?, ?, ?, ?, ? `;
  const dupGuard = (status: string) => `AND NOT EXISTS (SELECT 1 FROM payments WHERE provider_payment_id = ? AND status = '${status}')`;

  const payable = o.status === 'pending_payment' || o.status === 'expired';
  if (!payable || (o.payment_status === 'captured')) {
    // Money arrived for an order that is cancelled, already paid by another payment, etc.: keep a record and flag it for the owner.
    await db.batch([
      db.prepare(`${payRow(`pay_${randomToken(9)}`, 'captured_unmatched', '')}WHERE 1 = 1 ${dupGuard('captured_unmatched')}`).bind(o.id, input.amountPaise, input.razorpayOrderId, input.paymentId, `Payment received while order was ${o.status}/${o.payment_status}; needs refund or review`, at, input.paymentId),
      db.prepare('UPDATE orders SET amount_mismatch_flag = 1, updated_at = ? WHERE id = ?').bind(at, o.id),
    ]);
    return 'orphan';
  }
  if (input.amountPaise !== null && input.amountPaise !== o.total) {
    await db.batch([
      db.prepare(`${payRow(`pay_${randomToken(9)}`, 'amount_mismatch', '')}WHERE 1 = 1 ${dupGuard('amount_mismatch')}`).bind(o.id, input.amountPaise, input.razorpayOrderId, input.paymentId, `Expected ${o.total} paise, received ${input.amountPaise}`, at, input.paymentId),
      db.prepare("UPDATE orders SET payment_status = 'amount_mismatch', amount_mismatch_flag = 1, razorpay_payment_id = ?, updated_at = ? WHERE id = ? AND status IN ('pending_payment','expired')").bind(input.paymentId, at, o.id),
    ]);
    return 'mismatch';
  }

  const gate = `pay_${randomToken(9)}`;
  const g = 'EXISTS (SELECT 1 FROM payments WHERE id = ?)';
  const fy = getFinancialYearCode(now);
  const prefix = (await loadEffectiveConfig(getDb(db))).gstDisplay.invoicePrefix;
  const items = (await db.prepare('SELECT sku_id, qty FROM order_items WHERE order_id = ?').bind(o.id).all<{ sku_id: string; qty: number }>()).results;
  const note = o.status === 'expired' ? 'Captured after the hold expired; stock was taken again, check availability' : '';
  const stmts: D1PreparedStatement[] = [
    db.prepare(`${payRow(gate, 'captured', note)}WHERE EXISTS (SELECT 1 FROM orders WHERE id = ? AND status IN ('pending_payment','expired') AND payment_status != 'captured') ${dupGuard('captured')}`).bind(o.id, o.total, input.razorpayOrderId, input.paymentId, note, at, o.id, input.paymentId),
    db.prepare('INSERT OR IGNORE INTO invoice_counters (fy, last_no) VALUES (?, 0)').bind(fy),
    db.prepare(`UPDATE invoice_counters SET last_no = last_no + 1 WHERE fy = ? AND ${g} AND (SELECT invoice_no FROM orders WHERE id = ?) IS NULL`).bind(fy, gate, o.id),
    db.prepare(`UPDATE orders SET invoice_no = COALESCE(invoice_no, ? || '/' || ? || '/' || printf('%05d', (SELECT last_no FROM invoice_counters WHERE fy = ?))), status = 'paid', payment_status = 'captured', razorpay_payment_id = ?, updated_at = ? WHERE id = ? AND ${g}`).bind(prefix, fy, fy, input.paymentId, at, o.id, gate),
    ...items.map((i) => db.prepare(`UPDATE skus SET stock_qty = MAX(stock_qty - ?, 0) WHERE id = ? AND ${g}`).bind(i.qty, i.sku_id, gate)),
    db.prepare(`UPDATE reservations SET released_at = ? WHERE order_id = ? AND released_at IS NULL AND ${g}`).bind(at, o.id, gate),
  ];
  if (o.status === 'expired' && o.coupon_code) stmts.push(db.prepare(`UPDATE coupons SET used_count = used_count + 1 WHERE code = ? AND ${g}`).bind(o.coupon_code, gate));
  await db.batch(stmts);
  const won = await db.prepare('SELECT 1 AS x FROM payments WHERE id = ?').bind(gate).first();
  if (!won) return 'already';
  const paid = await loadOrder(db, 'id = ?', o.id);
  if (paid) await notifyOrder(env, deps, paid, 'payment_received');
  return 'paid';
}

export async function recordPaymentFailure(env: Env, deps: Deps, input: { orderId: string; razorpayOrderId: string; paymentId: string; reason: string }): Promise<void> {
  await env.DB
    .prepare("INSERT INTO payments (id, order_id, provider, status, amount_paise, provider_order_id, provider_payment_id, note, created_at) SELECT ?, ?, 'razorpay', 'failed', NULL, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM payments WHERE provider_payment_id = ? AND status = 'failed')")
    .bind(`pay_${randomToken(9)}`, input.orderId, input.razorpayOrderId, input.paymentId, input.reason.slice(0, 200), deps.now().toISOString(), input.paymentId)
    .run();
}

/** Expire unpaid orders past their hold and release their stock and coupon use. Run by the cron in W8; safe to run repeatedly. */
export async function expireDueOrders(env: Env, now: Date): Promise<number> {
  const db = env.DB;
  const at = now.toISOString();
  const due = (await db.prepare("SELECT id FROM orders WHERE status = 'pending_payment' AND payment_status = 'pending' AND pay_by != '' AND pay_by <= ? LIMIT 100").bind(at).all<{ id: string }>()).results;
  for (const { id } of due) {
    await db.batch([
      db.prepare("UPDATE orders SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'pending_payment' AND payment_status = 'pending'").bind(at, id),
      db.prepare("UPDATE coupons SET used_count = used_count - 1 WHERE code = (SELECT coupon_code FROM orders WHERE id = ? AND status = 'expired') AND used_count > 0 AND EXISTS (SELECT 1 FROM reservations WHERE order_id = ? AND released_at IS NULL)").bind(id, id),
      db.prepare("UPDATE reservations SET released_at = ? WHERE order_id = ? AND released_at IS NULL AND EXISTS (SELECT 1 FROM orders WHERE id = ? AND status = 'expired')").bind(at, id, id),
    ]);
  }
  return due.length;
}
