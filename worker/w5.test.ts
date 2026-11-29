import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SEED_COUPONS, SEED_SKUS } from '../src/api/mock/seed';
import { clientConfig } from '../src/config/client.config';
import { createApp } from './index';
import { hmacHex } from './lib/crypto';
import { expireDueOrders } from './services/orders';
import { createTestDb, type TestDb } from './test/d1';

const KEY_SECRET = 'local-razorpay-key-secret';
const HOOK_SECRET = 'local-razorpay-webhook-secret';
const T0 = new Date('2026-11-24T06:30:00.000Z'); // Tuesday 12:00 IST, shop open
let clock = T0;
let t: TestDb;
let mails: Array<{ to: string; text: string }> = [];
const app = createApp(undefined, { now: () => clock, sendEmail: async (_e, m) => { mails.push(m); } });

let n = 0;
const nextPhone = () => `98765${String(++n).padStart(5, '0')}`;
const nextKey = () => `idem-${++n}-${Math.random().toString(36).slice(2, 10)}`;
const base = (over: Record<string, unknown> = {}) => ({
  lines: [{ skuId: 'sku-ab-200', qty: 2 }], mode: 'pickup', paymentMethod: 'razorpay', customerName: 'Test Buyer', phone: nextPhone(), email: 'buyer@example.com',
  stateCode: '36', acceptTerms: true, turnstileToken: 'tok', ...over,
});
const req = (a: ReturnType<typeof createApp>, method: string, path: string, body?: unknown, headers: Record<string, string> = {}, env: object = t.env) =>
  a.request(`http://x.test/api${path}`, { method, headers: { 'content-type': 'application/json', origin: 'http://x.test', 'cf-connecting-ip': `10.1.0.${++n % 250}`, ...headers }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) }, env);
const place = (body = base(), key = nextKey(), headers: Record<string, string> = {}) => req(app, 'POST', '/orders', body, { 'idempotency-key': key, ...headers });
type Order = { id: string; publicCode: string; status: string; paymentStatus: string; total: number; razorpayOrderId: string | null; invoiceNo: string | null; invoiceToken: string; phone: string; buyerType: string; paymentAttempts: Array<{ status: string; note: string }>; amountMismatchFlag: boolean; items: Array<{ unitPaise: number }> };
const placeOk = async (body = base()): Promise<Order> => { const r = await place(body); expect(r.status).toBe(201); return (await r.json()) as Order; };

const sign = (orderId: string, paymentId: string) => hmacHex(KEY_SECRET, `${orderId}|${paymentId}`);
const verify = async (o: Order, paymentId = 'pay_TEST000001') => req(app, 'POST', '/payments/razorpay/verify', { publicCode: o.publicCode, razorpayOrderId: o.razorpayOrderId, razorpayPaymentId: paymentId, razorpaySignature: await sign(o.razorpayOrderId!, paymentId) });
const hook = async (event: string, o: Order, over: { id?: string; amount?: number; eventId?: string; secret?: string } = {}) => {
  const raw = JSON.stringify({ event, payload: { payment: { entity: { id: over.id ?? 'pay_TEST000001', order_id: o.razorpayOrderId, amount: over.amount ?? o.total, status: 'captured' } } } });
  return req(app, 'POST', '/webhooks/razorpay', raw, { 'x-razorpay-signature': await hmacHex(over.secret ?? HOOK_SECRET, raw), 'x-razorpay-event-id': over.eventId ?? `evt_${++n}` });
};
const one = <T>(sql: string, ...b: unknown[]) => t.DB.prepare(sql).bind(...b).first<T>();
const stock = async (id: string) => (await one<{ s: number }>('select stock_qty s from skus where id = ?', id))!.s;
const count = async (table: string, where = '1=1', ...b: unknown[]) => (await one<{ n: number }>(`select count(*) n from ${table} where ${where}`, ...b))!.n;

beforeAll(async () => { t = await createTestDb(); }, 60_000);
afterAll(async () => t?.dispose());
beforeEach(async () => {
  clock = T0; mails = [];
  for (const tbl of ['email_log', 'payments', 'reservations', 'order_items', 'orders', 'webhook_events', 'rate_limits', 'invoice_counters']) await t.DB.prepare(`delete from ${tbl}`).run();
  for (const s of SEED_SKUS) await t.DB.prepare('update skus set stock_qty = ? where id = ?').bind(s.stockQty, s.id).run();
  for (const c of SEED_COUPONS) await t.DB.prepare('update coupons set used_count = ?, max_uses = ?, active = 1 where code = ?').bind(c.usedCount, c.maxUses, c.code).run();
});

describe('W5 create order (online payment)', () => {
  it('creates a pending order with a provider order, a stock hold and server-computed totals', async () => {
    const o = await placeOk();
    expect(o).toMatchObject({ status: 'pending_payment', paymentStatus: 'pending', buyerType: 'retail' });
    expect(o.publicCode).toMatch(/^[2-9A-HJ-NP-Z]{8}$/);
    expect(o.razorpayOrderId).toMatch(/^order_/);
    expect(o.invoiceNo).toBeNull();
    const q = (await (await req(app, 'POST', '/cart/quote', { lines: [{ skuId: 'sku-ab-200', qty: 2 }], mode: 'pickup', stateCode: '36' })).json()) as { total: number };
    expect(o.total).toBe(q.total);
    expect(await stock('sku-ab-200')).toBe(65); // paid stock is only taken on payment
    expect(await count('reservations', 'order_id = ? and released_at is null', o.id)).toBe(1);
    const cat = (await (await req(app, 'GET', '/catalog')).json()) as { skus: Array<{ id: string; stockQty: number }> };
    expect(cat.skus.find((s) => s.id === 'sku-ab-200')!.stockQty).toBe(63); // shoppers see stock minus holds
    expect(o.paymentAttempts.map((p) => p.status)).toEqual(['created']);
  });

  it('ignores client prices and totals', async () => {
    const o = await placeOk({ ...base(), total: 1, subtotal: 1, lines: [{ skuId: 'sku-ab-200', qty: 2, unitPaise: 1 }] } as never);
    expect(o.total).toBeGreaterThan(1000);
    expect(o.items[0]!.unitPaise).toBe(9500);
  });

  it('is idempotent: the same key returns the same order, also when sent at the same time', async () => {
    const key = nextKey();
    const body = base();
    const [a, b] = await Promise.all([place(body, key), place(body, key)]);
    const [ja, jb] = [(await a.json()) as Order, (await b.json()) as Order];
    expect(ja.id).toBe(jb.id);
    expect([a.status, b.status].sort()).toEqual([200, 201].sort());
    const again = await place(body, key);
    expect(again.status).toBe(200);
    expect(await count('orders')).toBe(1);
    expect(await count('reservations')).toBe(1);
  });

  it('needs a valid Idempotency-Key, valid body, terms accepted and a delivery address when not pickup', async () => {
    expect((await req(app, 'POST', '/orders', base())).status).toBe(400);
    expect((await place(base(), 'short')).status).toBe(400);
    expect((await place({ ...base(), acceptTerms: false } as never)).status).toBe(400);
    expect((await place({ ...base(), phone: '12345' })).status).toBe(400);
    const r = await place(base({ mode: 'courier', pincode: '560001', stateCode: '29' }));
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: { field: string } }).error.field).toBe('addressLine1');
    expect(await count('orders')).toBe(0);
  });

  it('sold-out and over-stock orders are refused and leave nothing behind', async () => {
    for (const lines of [[{ skuId: 'sku-kb-500', qty: 1 }], [{ skuId: 'sku-km-500', qty: 9 }]]) {
      const r = await place(base({ lines }));
      expect(r.status).toBe(409);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('OUT_OF_STOCK');
    }
    expect(await count('orders')).toBe(0);
  });

  it('never oversells under a burst: 4 in stock, 7 simultaneous buyers, exactly 4 win', async () => {
    const results = await Promise.all(Array.from({ length: 7 }, () => place(base({ lines: [{ skuId: 'sku-km-500', qty: 1 }] }))));
    const codes = results.map((r) => r.status);
    expect(codes.filter((c) => c === 201)).toHaveLength(4);
    expect(codes.filter((c) => c === 409)).toHaveLength(3);
    expect(await count('orders')).toBe(4);
    const held = await one<{ q: number }>('select sum(qty) q from reservations where sku_id = ? and released_at is null', 'sku-km-500');
    expect(held!.q).toBe(4);
  });

  it('a coupon is counted at order time', async () => {
    const o = await placeOk(base({ lines: [{ skuId: 'sku-ab-1000', qty: 2 }], couponCode: 'NAMKEEN10' }));
    expect(o.paymentAttempts).toHaveLength(1);
    expect((await one<{ u: number }>("select used_count u from coupons where code = 'NAMKEEN10'"))!.u).toBe(SEED_COUPONS.find((c) => c.code === 'NAMKEEN10')!.usedCount + 1);
  });
});

describe('W5 payment: verify and webhook', () => {
  it('verify with a valid signature marks the order paid exactly once and takes stock', async () => {
    const o = await placeOk();
    const r = await verify(o);
    expect(r.status).toBe(200);
    const j = (await r.json()) as { ok: boolean; order: Order };
    expect(j.order).toMatchObject({ status: 'paid', paymentStatus: 'captured', invoiceNo: 'BHN/26-27/00001' });
    expect(await stock('sku-ab-200')).toBe(63);
    expect(await count('reservations', 'order_id = ? and released_at is null', o.id)).toBe(0);
    for (let i = 0; i < 3; i++) expect((await verify(o)).status).toBe(200); // repeated callbacks
    expect(await stock('sku-ab-200')).toBe(63);
    expect(await count('payments', "order_id = ? and status = 'captured'", o.id)).toBe(1);
    expect((await one<{ n: string }>('select invoice_no n from orders where id = ?', o.id))!.n).toBe('BHN/26-27/00001');
  });

  it('rejects a forged signature, the wrong order id, and unknown orders', async () => {
    const o = await placeOk();
    const bad = await req(app, 'POST', '/payments/razorpay/verify', { publicCode: o.publicCode, razorpayOrderId: o.razorpayOrderId, razorpayPaymentId: 'pay_TEST000001', razorpaySignature: 'a'.repeat(64) });
    expect(bad.status).toBe(402);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe('PAYMENT_FAILED');
    const wrongOrder = await req(app, 'POST', '/payments/razorpay/verify', { publicCode: o.publicCode, razorpayOrderId: 'order_other0001', razorpayPaymentId: 'pay_TEST000001', razorpaySignature: await sign('order_other0001', 'pay_TEST000001') });
    expect(wrongOrder.status).toBe(404);
    const unknown = await req(app, 'POST', '/payments/razorpay/verify', { publicCode: 'ZZZZZZZZ', razorpayOrderId: 'order_x00000001', razorpayPaymentId: 'pay_TEST000001', razorpaySignature: 'a'.repeat(64) });
    expect(unknown.status).toBe(404);
    expect((await one<{ s: string }>('select status s from orders where id = ?', o.id))!.s).toBe('pending_payment');
    expect(await stock('sku-ab-200')).toBe(65);
  });

  it('webhook: bad or missing signature is 401 and changes nothing; good one pays the order', async () => {
    const o = await placeOk();
    expect((await hook('payment.captured', o, { secret: 'wrong' })).status).toBe(401);
    expect((await req(app, 'POST', '/webhooks/razorpay', '{}', { 'x-razorpay-event-id': 'e1' })).status).toBe(401);
    expect((await one<{ s: string }>('select status s from orders where id = ?', o.id))!.s).toBe('pending_payment');
    const ok = await hook('payment.captured', o);
    expect(ok.status).toBe(200);
    expect(await one('select 1 x from orders where id = ? and status = ? and payment_status = ?', o.id, 'paid', 'captured')).toBeTruthy();
    expect(await stock('sku-ab-200')).toBe(63);
  });

  it('a repeated webhook event id is acknowledged without doing the work twice', async () => {
    const o = await placeOk();
    const eventId = 'evt_same_one';
    const a = await (await hook('payment.captured', o, { eventId })).json();
    const b = await (await hook('payment.captured', o, { eventId })).json();
    expect(a).toEqual({ ok: true });
    expect(b).toEqual({ ok: true, duplicate: true });
    expect(await stock('sku-ab-200')).toBe(63);
    expect(await count('webhook_events', 'event_id = ?', eventId)).toBe(1);
  });

  it('verify then webhook (different event ids, same payment) and a burst of both pay the order once', async () => {
    const o = await placeOk();
    await Promise.all([verify(o), hook('payment.captured', o), hook('order.paid', o), verify(o), hook('payment.captured', o)]);
    expect(await stock('sku-ab-200')).toBe(63);
    expect(await count('payments', "order_id = ? and status = 'captured'", o.id)).toBe(1);
    expect(await count('invoice_counters', 'last_no = 1')).toBe(1);
    expect(await count('orders', "invoice_no = 'BHN/26-27/00001'")).toBe(1);
  });

  it('an unfinished earlier delivery (event stored, not processed) is processed on retry', async () => {
    const o = await placeOk();
    await t.DB.prepare("insert into webhook_events (event_id, provider, event_type, received_at) values ('evt_retry', 'razorpay', 'payment.captured', ?)").bind(clock.toISOString()).run();
    expect(await (await hook('payment.captured', o, { eventId: 'evt_retry' })).json()).toEqual({ ok: true });
    expect((await one<{ s: string }>('select status s from orders where id = ?', o.id))!.s).toBe('paid');
  });

  it('an amount that differs from the order total is not accepted as payment and is flagged', async () => {
    const o = await placeOk();
    expect((await hook('payment.captured', o, { amount: o.total - 100 })).status).toBe(200);
    const row = (await one<{ status: string; payment_status: string; f: number }>('select status, payment_status, amount_mismatch_flag f from orders where id = ?', o.id))!;
    expect(row).toEqual({ status: 'pending_payment', payment_status: 'amount_mismatch', f: 1 });
    expect(await stock('sku-ab-200')).toBe(65);
    expect(await count('payments', "status = 'amount_mismatch'")).toBe(1);
  });

  it('payment.failed is recorded and leaves the order payable; unknown orders are acknowledged', async () => {
    const o = await placeOk();
    expect((await hook('payment.failed', o, { id: 'pay_FAILED0001' })).status).toBe(200);
    expect((await hook('payment.failed', o, { id: 'pay_FAILED0001' })).status).toBe(200);
    expect(await count('payments', "status = 'failed'")).toBe(1);
    expect((await one<{ s: string }>('select status s from orders where id = ?', o.id))!.s).toBe('pending_payment');
    expect((await hook('payment.captured', { ...o, razorpayOrderId: 'order_nobody0001' })).status).toBe(200);
    expect((await hook('refund.processed', o)).status).toBe(200);
  });

  it('a second, different payment on an already paid order is kept for review, not applied', async () => {
    const o = await placeOk();
    await verify(o, 'pay_FIRST000001');
    await hook('payment.captured', o, { id: 'pay_SECOND00001' });
    expect(await stock('sku-ab-200')).toBe(63);
    expect(await count('payments', "status = 'captured_unmatched'")).toBe(1);
    expect((await one<{ f: number }>('select amount_mismatch_flag f from orders where id = ?', o.id))!.f).toBe(1);
  });

  it('createRazorpayOrder returns the same provider order and the real total; refuses paid or expired orders', async () => {
    const o = await placeOk();
    const r = (await (await req(app, 'POST', '/payments/razorpay/order', { publicCode: o.publicCode })).json()) as { razorpayOrderId: string; amountPaise: number; keyId: string };
    expect(r).toMatchObject({ razorpayOrderId: o.razorpayOrderId, amountPaise: o.total });
    expect(r.keyId).toBeTruthy();
    clock = new Date(T0.getTime() + 16 * 60_000);
    expect((await req(app, 'POST', '/payments/razorpay/order', { publicCode: o.publicCode })).status).toBe(400);
    clock = T0;
    await verify(o);
    expect((await req(app, 'POST', '/payments/razorpay/order', { publicCode: o.publicCode })).status).toBe(400);
    expect((await req(app, 'POST', '/payments/razorpay/order', { publicCode: 'ZZZZZZZZ' })).status).toBe(404);
  });

  it('webhook and checkout fail closed outside local without secrets', async () => {
    const raw = '{}';
    const r = await app.request('http://x.test/api/webhooks/razorpay', { method: 'POST', headers: { 'x-razorpay-signature': await hmacHex('x', raw), 'x-razorpay-event-id': 'e' }, body: raw }, { ...t.env, ENVIRONMENT: 'production' });
    expect(r.status).toBe(500);
  });
});

describe('W5 expiry and late payment', () => {
  it('unpaid orders expire after 15 minutes: hold and coupon use are released, stock returns to shoppers', async () => {
    const o = await placeOk(base({ lines: [{ skuId: 'sku-ab-1000', qty: 2 }], couponCode: 'NAMKEEN10' }));
    const used = (await one<{ u: number }>("select used_count u from coupons where code = 'NAMKEEN10'"))!.u;
    clock = new Date(T0.getTime() + 14 * 60_000);
    expect(await expireDueOrders({ ...t.env } as never, clock)).toBe(0);
    clock = new Date(T0.getTime() + 15 * 60_000 + 1000);
    expect(await expireDueOrders({ ...t.env } as never, clock)).toBe(1);
    expect(await expireDueOrders({ ...t.env } as never, clock)).toBe(0); // repeat is harmless
    expect((await one<{ s: string }>('select status s from orders where id = ?', o.id))!.s).toBe('expired');
    expect(await count('reservations', 'order_id = ? and released_at is null', o.id)).toBe(0);
    expect((await one<{ u: number }>("select used_count u from coupons where code = 'NAMKEEN10'"))!.u).toBe(used - 1);
  });

  it('held stock frees up by time alone, before the cron runs', async () => {
    await placeOk(base({ lines: [{ skuId: 'sku-km-500', qty: 4 }] }));
    expect((await place(base({ lines: [{ skuId: 'sku-km-500', qty: 1 }] }))).status).toBe(409);
    clock = new Date(T0.getTime() + 16 * 60_000);
    expect((await place(base({ lines: [{ skuId: 'sku-km-500', qty: 1 }] }))).status).toBe(201);
  });

  it('a payment that lands after expiry still pays the order (recorded, stock taken, coupon counted again)', async () => {
    const o = await placeOk(base({ lines: [{ skuId: 'sku-ab-1000', qty: 2 }], couponCode: 'NAMKEEN10' }));
    clock = new Date(T0.getTime() + 20 * 60_000);
    await expireDueOrders(t.env as never, clock);
    const used = (await one<{ u: number }>("select used_count u from coupons where code = 'NAMKEEN10'"))!.u;
    expect((await hook('payment.captured', o)).status).toBe(200);
    expect(await one('select 1 x from orders where id = ? and status = ?', o.id, 'paid')).toBeTruthy();
    expect(await stock('sku-ab-1000')).toBe(25 - 2);
    expect((await one<{ u: number }>("select used_count u from coupons where code = 'NAMKEEN10'"))!.u).toBe(used + 1);
    expect((await one<{ note: string }>("select note from payments where status = 'captured'"))!.note).toContain('after the hold expired');
  });

  it('late payment with stock gone never drives stock below zero', async () => {
    const o = await placeOk(base({ lines: [{ skuId: 'sku-km-500', qty: 4 }] }));
    clock = new Date(T0.getTime() + 20 * 60_000);
    await expireDueOrders(t.env as never, clock);
    await t.DB.prepare("update skus set stock_qty = 1 where id = 'sku-km-500'").run(); // someone else bought it meanwhile
    expect((await hook('payment.captured', o)).status).toBe(200);
    expect(await stock('sku-km-500')).toBe(0);
    expect((await one<{ s: string }>('select status s from orders where id = ?', o.id))!.s).toBe('paid');
  });
});

describe('W5 cash on delivery', () => {
  const cod = (over: Record<string, unknown> = {}) => base({ lines: [{ skuId: 'sku-ab-200', qty: 3 }], paymentMethod: 'cod', mode: 'local', pincode: clientConfig.zones[0]!.pincodes[0], addressLine1: '12 Road No 1, Banjara Hills', ...over });
  it('COD is confirmed at once: stock is taken, the invoice number is allocated, numbers run in sequence', async () => {
    const a = await placeOk(cod());
    const b = await placeOk(cod());
    expect(a).toMatchObject({ status: 'paid', paymentStatus: 'cod_pending', invoiceNo: 'BHN/26-27/00001', razorpayOrderId: null });
    expect(b.invoiceNo).toBe('BHN/26-27/00002');
    expect(await stock('sku-ab-200')).toBe(59);
    expect(await count('reservations')).toBe(0);
  });
  it('COD over the limit, or sold out, is refused with nothing left behind', async () => {
    const big = await place(cod({ lines: [{ skuId: 'sku-ab-1000', qty: 80 }] }));
    expect(big.status).toBeGreaterThanOrEqual(400);
    const gone = await place(cod({ lines: [{ skuId: 'sku-kb-500', qty: 1 }] }));
    expect(gone.status).toBe(409);
    expect(await count('orders')).toBe(0);
  });
  it('COD never oversells under a burst', async () => {
    const results = await Promise.all(Array.from({ length: 7 }, () => place(cod({ lines: [{ skuId: 'sku-km-500', qty: 1 }] }))));
    expect(results.filter((r) => r.status === 201)).toHaveLength(4);
    expect(await stock('sku-km-500')).toBe(0);
    expect(await count('orders', 'invoice_no is not null')).toBe(4);
  });
  it('a coupon at its limit rolls the whole COD order back (stock and coupon restored)', async () => {
    await t.DB.prepare("update coupons set max_uses = 5, used_count = 4 where code = 'NAMKEEN10'").run();
    const rs = await Promise.all([1, 2].map(() => place(cod({ lines: [{ skuId: 'sku-ab-1000', qty: 1 }], couponCode: 'NAMKEEN10' }))));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(1);
    expect(rs.filter((r) => r.status !== 201).every((r) => r.status === 422)).toBe(true);
    expect((await one<{ u: number }>("select used_count u from coupons where code = 'NAMKEEN10'"))!.u).toBe(5);
    expect(await stock('sku-ab-1000')).toBe(24);
    expect(await count('orders')).toBe(1);
  });
});

describe('W5 order lookup, invoice link, wholesale, Turnstile, provider', () => {
  it('order lookup needs the right last 4 phone digits and is rate limited; invoice needs the token', async () => {
    const o = await placeOk();
    const last4 = o.phone.slice(-4);
    expect((await req(app, 'GET', `/orders/${o.publicCode.toLowerCase()}?last4=${last4}`)).status).toBe(200);
    expect((await req(app, 'GET', `/orders/${o.publicCode}?last4=0000`)).status).toBe(404);
    expect((await req(app, 'GET', `/orders/${o.publicCode}`)).status).toBe(404);
    expect((await req(app, 'GET', `/orders/${o.publicCode}/invoice?t=${o.invoiceToken}`)).status).toBe(200);
    expect((await req(app, 'GET', `/orders/${o.publicCode}/invoice?t=wrong`)).status).toBe(403);
    expect((await req(app, 'GET', `/orders/${o.publicCode}/invoice`)).status).toBe(403);
    let last = 0;
    for (let i = 0; i < 12; i++) last = (await req(app, 'GET', `/orders/${o.publicCode}?last4=${String(i).padStart(4, '1')}`, undefined, { 'cf-connecting-ip': '7.7.7.7' })).status;
    expect(last).toBe(429);
  });

  it('an approved wholesale buyer is charged wholesale prices on the server and the order is linked to them', async () => {
    await t.DB.prepare("insert into customers (id, name, phone, email, buyer_type, business_name, gstin, state_code, address, wholesale_status, created_at) values ('cust_w1','Ravi','9876500001','ravi@w.example','wholesale','Sri Sai','36AABCU9603R1ZO','36','Begum Bazaar Hyderabad','approved', ?)").bind(clock.toISOString()).run();
    await req(app, 'POST', '/auth/otp', { email: 'ravi@w.example', role: 'wholesale' });
    const code = /(\d{6})/.exec(mails.at(-1)!.text)![1]!;
    const ver = await req(app, 'POST', '/auth/verify', { email: 'ravi@w.example', role: 'wholesale', otp: code });
    const cookie = (ver.headers.get('set-cookie') ?? '').split(';')[0]!;
    const r = await place(base({ lines: [{ skuId: 'sku-ab-200', qty: 10 }] }), nextKey(), { cookie });
    expect(r.status).toBe(201);
    const o = (await r.json()) as Order;
    expect(o.buyerType).toBe('wholesale');
    expect(o.items[0]!.unitPaise).toBe(6800);
    expect((await one<{ c: string }>('select customer_id c from orders where id = ?', o.id))!.c).toBe('cust_w1');
    const anon = await placeOk(base({ lines: [{ skuId: 'sku-ab-200', qty: 10 }] }));
    expect(anon.items[0]!.unitPaise).toBe(9500);
  });

  it('Turnstile is enforced when configured: a failing check blocks the order before anything is written', async () => {
    const strict = createApp(undefined, { now: () => clock, fetch: async () => new Response('{"success":false}') });
    const r = await req(strict, 'POST', '/orders', base(), { 'idempotency-key': nextKey() }, { ...t.env, TURNSTILE_SECRET: 's' });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: { field: string } }).error.field).toBe('turnstileToken');
    expect(await count('orders')).toBe(0);
    const open = createApp(undefined, { now: () => clock, fetch: async () => new Response('{"success":true}') });
    expect((await req(open, 'POST', '/orders', base(), { 'idempotency-key': nextKey() }, { ...t.env, TURNSTILE_SECRET: 's' })).status).toBe(201);
  });

  it('with real Razorpay keys the provider order uses Basic auth, the server total in paise and the order code as receipt', async () => {
    let seen: { url: string; auth: string; body: { amount: number; currency: string; receipt: string } } | undefined;
    const live = createApp(undefined, { now: () => clock, fetch: async (u, i) => { seen = { url: u, auth: String((i?.headers as Record<string, string>).authorization), body: JSON.parse(String(i?.body)) }; return new Response('{"id":"order_Real000001"}'); } });
    const r = await req(live, 'POST', '/orders', base(), { 'idempotency-key': nextKey() }, { ...t.env, RAZORPAY_KEY_ID: 'rzp_test_abc', RAZORPAY_KEY_SECRET: 'sec' });
    const o = (await r.json()) as Order;
    expect(o.razorpayOrderId).toBe('order_Real000001');
    expect(seen!.url).toBe('https://api.razorpay.com/v1/orders');
    expect(seen!.auth).toBe(`Basic ${btoa('rzp_test_abc:sec')}`);
    expect(seen!.body).toEqual({ amount: o.total, currency: 'INR', receipt: o.publicCode });
  });

  it('if Razorpay is down the order is rolled back: no order, no hold, coupon restored', async () => {
    const down = createApp(undefined, { now: () => clock, fetch: async () => new Response('{}', { status: 502 }) });
    const r = await req(down, 'POST', '/orders', base({ lines: [{ skuId: 'sku-ab-1000', qty: 2 }], couponCode: 'NAMKEEN10' }), { 'idempotency-key': nextKey() }, { ...t.env, RAZORPAY_KEY_ID: 'k', RAZORPAY_KEY_SECRET: 's' });
    expect(r.status).toBe(500);
    expect(await count('orders')).toBe(0);
    expect(await count('reservations')).toBe(0);
    expect((await one<{ u: number }>("select used_count u from coupons where code = 'NAMKEEN10'"))!.u).toBe(SEED_COUPONS.find((c) => c.code === 'NAMKEEN10')!.usedCount);
  });

  it('order creation is rate limited per phone number', async () => {
    const phone = nextPhone();
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) codes.push((await place(base({ phone }))).status);
    expect(codes.slice(0, 5)).toEqual([201, 201, 201, 201, 201]);
    expect(codes.slice(5)).toEqual([429, 429]);
  });
});
