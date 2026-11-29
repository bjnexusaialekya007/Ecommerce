import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SEED_COUPONS, SEED_SKUS } from '../src/api/mock/seed';
import { clientConfig } from '../src/config/client.config';
import { makeDeps } from './context';
import { createApp, runScheduled } from './index';
import { hmacHex } from './lib/crypto';
import { createTestDb, type TestDb } from './test/d1';

const OWNER = clientConfig.adminAllowlist[0]!;
const T0 = new Date('2026-11-24T06:30:00.000Z');
let clock = T0;
let t: TestDb;
let failMail = false;
let mails: Array<{ to: string; subject: string; text: string }> = [];
let ownerCookie = '';
const deps = { now: () => clock, sendEmail: async (_e: unknown, m: { to: string; subject: string; text: string }) => { if (failMail) throw new Error('provider down'); mails.push(m); } };
const fullDeps = makeDeps(deps);
const app = createApp(undefined, fullDeps);

let n = 0;
const rq = (method: string, path: string, body?: unknown, cookie: string | null = ownerCookie, extra: Record<string, string> = {}) =>
  app.request(`http://x.test/api${path}`, { method, headers: { 'content-type': 'application/json', origin: 'http://x.test', 'cf-connecting-ip': `10.8.0.${++n % 250}`, ...(cookie ? { cookie } : {}), ...extra }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) }, t.env);
const get = (p: string, cookie: string | null = ownerCookie) => rq('GET', p, undefined, cookie);
const post = (p: string, b: unknown, cookie: string | null = ownerCookie) => rq('POST', p, b, cookie);
const j = async <T = any>(r: Response): Promise<T> => (await r.json()) as T;
const one = <T>(sql: string, ...b: unknown[]) => t.DB.prepare(sql).bind(...b).first<T>();
const count = async (table: string, where = '1=1', ...b: unknown[]) => (await one<{ n: number }>(`select count(*) n from ${table} where ${where}`, ...b))!.n;

async function login(email: string, role: 'admin' | 'wholesale'): Promise<string> {
  await rq('POST', '/auth/otp', { email, role }, null);
  const code = /(\d{6})/.exec(mails.at(-1)!.text)![1]!;
  const r = await rq('POST', '/auth/verify', { email, role, otp: code }, null);
  expect(r.status).toBe(200);
  return (r.headers.get('set-cookie') ?? '').split(';')[0]!;
}
const orderBody = (over: Record<string, unknown> = {}) => ({ lines: [{ skuId: 'sku-ab-200', qty: 2 }], mode: 'pickup', paymentMethod: 'razorpay', customerName: 'Test Buyer', phone: `98765${String(++n).padStart(5, '0')}`, email: 'buyer@example.com', stateCode: '36', acceptTerms: true, turnstileToken: 't', ...over });
const create = async (over: Record<string, unknown> = {}, key = `k-${++n}-abcdefgh`) => rq('POST', '/orders', orderBody(over), null, { 'idempotency-key': key });
const sig = async (o: any, pid: string) => hmacHex('local-razorpay-key-secret', `${o.razorpayOrderId}|${pid}`);
async function placeOrder(over: Record<string, unknown> = {}, pay = true): Promise<any> {
  const r = await create(over);
  expect(r.status).toBe(201);
  const o = await j(r);
  if (pay && o.paymentMethod === 'razorpay') {
    const pid = `pay_NTF${String(++n).padStart(7, '0')}`;
    const v = await rq('POST', '/payments/razorpay/verify', { publicCode: o.publicCode, razorpayOrderId: o.razorpayOrderId, razorpayPaymentId: pid, razorpaySignature: await sig(o, pid) }, null);
    expect(v.status).toBe(200);
    return (await j(v)).order;
  }
  return o;
}
const COD_OVER = { paymentMethod: 'cod', mode: 'local', pincode: clientConfig.zones[0]!.pincodes[0], lines: [{ skuId: 'sku-ab-200', qty: 3 }], addressLine1: '12 Road No 1, Banjara Hills' };
const to = (addr: string) => mails.filter((m) => m.to === addr);

beforeAll(async () => {
  t = await createTestDb();
  ownerCookie = await login(OWNER, 'admin');
}, 90_000);
afterAll(async () => t?.dispose());
beforeEach(async () => {
  clock = T0; mails = []; failMail = false;
  for (const tbl of ['email_log', 'payments', 'reservations', 'order_items', 'orders', 'webhook_events', 'rate_limits', 'invoice_counters', 'audit_log']) await t.DB.prepare(`delete from ${tbl}`).run();
  await t.DB.prepare("delete from customers where id like 'cust_w8%'").run();
  for (const s of SEED_SKUS) await t.DB.prepare('update skus set stock_qty = ? where id = ?').bind(s.stockQty, s.id).run();
  for (const c of SEED_COUPONS) await t.DB.prepare('update coupons set used_count = ?, max_uses = ?, active = 1 where code = ?').bind(c.usedCount, c.maxUses, c.code).run();
});

describe('W8 order emails', () => {
  it('online payment: customer gets one payment mail with invoice link, owner gets one alert; repeats of verify and webhook send nothing more', async () => {
    const o = await placeOrder();
    expect(to('buyer@example.com')).toHaveLength(1);
    expect(to(OWNER)).toHaveLength(1);
    const m = to('buyer@example.com')[0]!;
    expect(m.subject).toContain(o.publicCode);
    expect(m.text).toContain(`/order/${o.publicCode}`);
    expect(m.text).toContain(`/invoice/${o.publicCode}?t=${o.invoiceToken}`);
    expect(m.text).toContain(o.invoiceNo);
    // repeat verify + webhook (same payment) -> no new mail
    const pid = o.razorpayPaymentId;
    await rq('POST', '/payments/razorpay/verify', { publicCode: o.publicCode, razorpayOrderId: o.razorpayOrderId, razorpayPaymentId: pid, razorpaySignature: await sig(o, pid) }, null);
    const raw = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: pid, order_id: o.razorpayOrderId, amount: o.total } } } });
    for (let i = 0; i < 3; i++) await rq('POST', '/webhooks/razorpay', raw, null, { 'x-razorpay-signature': await hmacHex('local-razorpay-webhook-secret', raw), 'x-razorpay-event-id': `evt_${n}_${i}` });
    expect(mails).toHaveLength(2);
    expect(await count('email_log', "status = 'sent'")).toBe(2);
  });

  it('a burst of simultaneous verify and webhook calls for one payment still sends one customer mail and one owner alert', async () => {
    const o = await placeOrder({}, false);
    const pid = 'pay_NTFBURST001';
    const raw = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: pid, order_id: o.razorpayOrderId, amount: o.total } } } });
    const wsig = await hmacHex('local-razorpay-webhook-secret', raw);
    const s = await sig(o, pid);
    await Promise.all([
      ...[0, 1, 2, 3].map(() => rq('POST', '/payments/razorpay/verify', { publicCode: o.publicCode, razorpayOrderId: o.razorpayOrderId, razorpayPaymentId: pid, razorpaySignature: s }, null)),
      ...[0, 1, 2, 3].map((i) => rq('POST', '/webhooks/razorpay', raw, null, { 'x-razorpay-signature': wsig, 'x-razorpay-event-id': `evt_burst_${i}` })),
    ]);
    expect(to('buyer@example.com')).toHaveLength(1);
    expect(to(OWNER)).toHaveLength(1);
    expect(await count('email_log', "event = 'payment_received'")).toBe(1);
  });

  it('COD: placed mail + owner alert at once; an idempotent replay does not send again; no email address means only the owner is told', async () => {
    const key = `cod-${++n}-abcdefgh`;
    const r1 = await create(COD_OVER, key);
    expect([200, 201]).toContain(r1.status);
    expect(mails.map((m) => m.to).sort()).toEqual(['buyer@example.com', OWNER].sort());
    await create(COD_OVER, key);
    expect(mails).toHaveLength(2);
    mails = [];
    await create({ ...COD_OVER, email: '' });
    expect(mails.map((m) => m.to)).toEqual([OWNER]);
  });

  it('shipped, delivered, cancelled and refunded each mail the customer once, with tracking details when shipped; a second click sends nothing', async () => {
    const o = await placeOrder();
    mails = [];
    await post(`/admin/orders/${o.id}/transition`, { status: 'packed' });
    expect(mails).toHaveLength(0);
    await post(`/admin/orders/${o.id}/ship`, { courierName: 'Delhivery', trackingId: 'AWB777', trackingUrl: 'https://track.example/AWB777' });
    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toContain('on its way');
    expect(mails[0]!.text).toContain('AWB777');
    expect(mails[0]!.text).toContain('https://track.example/AWB777');
    expect((await post(`/admin/orders/${o.id}/ship`, { courierName: 'Delhivery', trackingId: 'AWB777' })).status).toBeGreaterThanOrEqual(400);
    expect(mails).toHaveLength(1);
    await post(`/admin/orders/${o.id}/transition`, { status: 'delivered' });
    await post(`/admin/orders/${o.id}/transition`, { status: 'delivered' });
    expect(mails.map((m) => m.subject.includes('delivered'))).toEqual([false, true]);

    const p = await placeOrder();
    mails = [];
    await post(`/admin/orders/${p.id}/transition`, { status: 'cancelled' });
    expect(mails.map((m) => m.subject)).toEqual([`Order ${p.publicCode} cancelled`]);
    const q = await placeOrder();
    mails = [];
    await post(`/admin/orders/${q.id}/transition`, { status: 'refunded' });
    expect(mails[0]!.subject).toContain('Refund');
  });

  it('wholesale approval and rejection mail the buyer', async () => {
    for (const id of ['cust_w8a', 'cust_w8b']) await t.DB.prepare("insert into customers (id, name, phone, email, buyer_type, business_name, gstin, state_code, address, wholesale_status, created_at) values (?,?,?,?, 'wholesale','Biz','36AABCU9603R1ZO','36','addr addr','pending', ?)").bind(id, 'Buyer ' + id, `98000${id.length}${n++}0`.slice(0, 10), `${id}@w.example`, T0.toISOString()).run();
    expect((await post('/admin/buyers/cust_w8a/approve', {})).status).toBe(200);
    expect((await post('/admin/buyers/cust_w8b/reject', { reason: 'GSTIN does not match business' })).status).toBe(200);
    expect(to('cust_w8a@w.example')[0]!.subject).toContain('approved');
    expect(to('cust_w8b@w.example')[0]!.text).toContain('GSTIN does not match business');
  });
});

describe('W8 failures, log and retry', () => {
  it('a mail outage never blocks payment or status changes; it is logged, flagged for the owner, and hidden from the public', async () => {
    failMail = true;
    const o = await placeOrder();
    expect(o).toMatchObject({ status: 'paid', paymentStatus: 'captured' }); // payment went through
    expect(o.emailLog).toEqual([]);
    expect(o.emailFailedFlag).toBe(false); // public view shows nothing
    const admin = await j<any>(await get(`/admin/orders/${o.id}`));
    expect(admin.emailFailedFlag).toBe(true);
    expect(admin.emailLog.map((e: any) => [e.event, e.status])).toEqual(expect.arrayContaining([['payment_received', 'failed'], ['owner_alert', 'failed']]));
    expect(admin.emailLog[0].error).toBe('provider down');
    expect(admin.emailLog[0].text).toBe(''); // bodies are not stored
    const tracked = await j<any>(await rq('GET', `/orders/${o.publicCode}?last4=${o.phone.slice(-4)}`, undefined, null));
    expect(tracked.emailLog).toEqual([]);
    const ship = await post(`/admin/orders/${o.id}/transition`, { status: 'packed' });
    expect(ship.status).toBe(200);
  });

  it('owner can resend: sends the failed mails again from the current order, logs attempt 2, clears the flag; nothing to resend is a clear error', async () => {
    failMail = true;
    const o = await placeOrder();
    failMail = false;
    mails = [];
    const r = await post(`/admin/orders/${o.id}/retry-email`, {});
    expect(r.status).toBe(200);
    const after = await j<any>(r);
    expect(after.emailFailedFlag).toBe(false);
    expect(mails.map((m) => m.to).sort()).toEqual(['buyer@example.com', OWNER].sort());
    expect(await count('email_log', "status = 'sent' and attempt = 2")).toBe(2);
    expect((await post(`/admin/orders/${o.id}/retry-email`, {})).status).toBe(400);
    expect((await post('/admin/orders/nope/retry-email', {})).status).toBe(404);
    expect((await post(`/admin/orders/${o.id}/retry-email`, {}, null)).status).toBe(401);
  });

  it('cron: expires unpaid orders past their hold, frees stock, and retries failed mail up to 3 attempts in total', async () => {
    const unpaid = await placeOrder({}, false);
    expect(await count('reservations', 'released_at is null')).toBeGreaterThan(0);
    failMail = true;
    const paid = await placeOrder();
    mails = [];
    clock = new Date(T0.getTime() + 16 * 60_000);
    const r1 = await runScheduled(t.env, fullDeps);
    expect(r1.expired).toBe(1);
    expect(r1.resent).toBe(0); // mail still down: attempt 2 fails
    expect((await one<{ status: string }>('select status from orders where id = ?', unpaid.id))!.status).toBe('expired');
    expect((await one<{ status: string }>('select status from orders where id = ?', paid.id))!.status).toBe('paid');
    expect(await count('reservations', 'released_at is null')).toBe(0);
    await runScheduled(t.env, fullDeps); // attempt 3 fails
    await runScheduled(t.env, fullDeps); // no more tries
    expect(await count('email_log', "status = 'failed' and attempt = 3")).toBe(2);
    expect(await count('email_log', 'attempt > 3')).toBe(0);
    // the owner can still resend by hand after the cron gave up
    failMail = false;
    expect((await post(`/admin/orders/${paid.id}/retry-email`, {})).status).toBe(200);
    // and a repeat run does nothing
    const again = await runScheduled(t.env, fullDeps);
    expect(again).toEqual({ expired: 0, resent: 0 });
  });

  it('cron resends mail once the provider is back, then stops', async () => {
    failMail = true;
    const o = await placeOrder();
    failMail = false;
    mails = [];
    const r = await runScheduled(t.env, fullDeps);
    expect(r.resent).toBe(2);
    expect(mails).toHaveLength(2);
    expect((await runScheduled(t.env, fullDeps)).resent).toBe(0);
    expect((await j<any>(await get(`/admin/orders/${o.id}`))).emailFailedFlag).toBe(false);
  });
});
