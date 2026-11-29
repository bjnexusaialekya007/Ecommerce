import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SEED_COUPONS, SEED_SKUS } from '../src/api/mock/seed';
import { clientConfig } from '../src/config/client.config';
import { createApp } from './index';
import { hmacHex } from './lib/crypto';
import { createTestDb, type TestDb } from './test/d1';

const OWNER = clientConfig.adminAllowlist[0]!;
const T0 = new Date('2026-11-24T06:30:00.000Z');
let clock = T0;
let t: TestDb;
let mails: Array<{ to: string; text: string }> = [];
let ownerCookie = '';
const app = createApp(undefined, { now: () => clock, sendEmail: async (_e, m) => { mails.push(m); } });

let n = 0;
const rq = (method: string, path: string, body?: unknown, cookie: string | null = ownerCookie, extra: Record<string, string> = {}) =>
  app.request(`http://x.test/api${path}`, { method, headers: { 'content-type': 'application/json', origin: 'http://x.test', 'cf-connecting-ip': `10.2.0.${++n % 250}`, ...(cookie ? { cookie } : {}), ...extra }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) }, t.env);
const get = (p: string, cookie: string | null = ownerCookie) => rq('GET', p, undefined, cookie);
const post = (p: string, b: unknown, cookie: string | null = ownerCookie) => rq('POST', p, b, cookie);
const j = async <T = any>(r: Response): Promise<T> => (await r.json()) as T;
const one = <T>(sql: string, ...b: unknown[]) => t.DB.prepare(sql).bind(...b).first<T>();
const count = async (table: string, where = '1=1', ...b: unknown[]) => (await one<{ n: number }>(`select count(*) n from ${table} where ${where}`, ...b))!.n;
const stock = async (id: string) => (await one<{ s: number }>('select stock_qty s from skus where id = ?', id))!.s;

async function login(email: string, role: 'admin' | 'wholesale'): Promise<string> {
  await rq('POST', '/auth/otp', { email, role }, null);
  const code = /(\d{6})/.exec(mails.at(-1)!.text)![1]!;
  const r = await rq('POST', '/auth/verify', { email, role, otp: code }, null);
  expect(r.status).toBe(200);
  return (r.headers.get('set-cookie') ?? '').split(';')[0]!;
}
const orderBody = (over: Record<string, unknown> = {}) => ({ lines: [{ skuId: 'sku-ab-200', qty: 2 }], mode: 'pickup', paymentMethod: 'razorpay', customerName: 'Test Buyer', phone: `98765${String(++n).padStart(5, '0')}`, email: 'buyer@example.com', stateCode: '36', acceptTerms: true, turnstileToken: 't', ...over });
async function placeOrder(over: Record<string, unknown> = {}, pay = true): Promise<any> {
  const r = await rq('POST', '/orders', orderBody(over), null, { 'idempotency-key': `k-${++n}-abcdefgh` });
  expect(r.status).toBe(201);
  const o = await j(r);
  if (pay && o.paymentMethod === 'razorpay') {
    const pid = `pay_ADM${String(++n).padStart(7, '0')}`;
    const v = await rq('POST', '/payments/razorpay/verify', { publicCode: o.publicCode, razorpayOrderId: o.razorpayOrderId, razorpayPaymentId: pid, razorpaySignature: await hmacHex('local-razorpay-key-secret', `${o.razorpayOrderId}|${pid}`) }, null);
    expect(v.status).toBe(200);
    return (await j(v)).order;
  }
  return o;
}

beforeAll(async () => {
  t = await createTestDb();
  ownerCookie = await login(OWNER, 'admin');
}, 90_000);
afterAll(async () => t?.dispose());
beforeEach(async () => {
  clock = T0; mails = [];
  for (const tbl of ['email_log', 'payments', 'reservations', 'order_items', 'orders', 'webhook_events', 'rate_limits', 'invoice_counters', 'audit_log', 'price_log', 'quote_requests']) await t.DB.prepare(`delete from ${tbl}`).run();
  await t.DB.prepare("delete from settings where key != 'shop_switch'").run();
  await t.DB.prepare("update settings set value = 'config' where key = 'shop_switch'").run();
  for (const s of SEED_SKUS) await t.DB.prepare('update skus set stock_qty = ? where id = ?').bind(s.stockQty, s.id).run();
  for (const c of SEED_COUPONS) await t.DB.prepare('update coupons set used_count = ?, max_uses = ?, active = 1 where code = ?').bind(c.usedCount, c.maxUses, c.code).run();
});

describe('W6 access control', () => {
  const ROUTES: Array<[string, string]> = [['GET', '/admin/orders'], ['GET', '/admin/orders/x'], ['POST', '/admin/orders/x/transition'], ['POST', '/admin/orders/x/ship'], ['POST', '/admin/orders/x/resolve-mismatch'],
    ['GET', '/admin/catalog'], ['POST', '/admin/products'], ['POST', '/admin/skus'], ['POST', '/admin/csv/dry-run'], ['POST', '/admin/csv/commit'], ['GET', '/admin/buyers'], ['POST', '/admin/buyers/x/approve'], ['POST', '/admin/buyers/x/reject'],
    ['GET', '/admin/quotes'], ['POST', '/admin/quotes/x'], ['GET', '/admin/coupons'], ['POST', '/admin/coupons'], ['POST', '/admin/shipping-rates'], ['POST', '/admin/zones'], ['POST', '/admin/settings'], ['POST', '/admin/shop-switch'],
    ['GET', '/admin/reports'], ['GET', '/admin/audit'], ['GET', '/admin/export'], ['GET', '/admin/config']];
  it('every admin route refuses anonymous visitors, garbage cookies and approved wholesale buyers', async () => {
    await t.DB.prepare("insert or ignore into customers (id, name, phone, email, buyer_type, business_name, gstin, state_code, address, wholesale_status, created_at) values ('cust_ac','A','9876500009','ac@w.example','wholesale','AC','36AABCU9603R1ZO','36','addr addr','approved', ?)").bind(T0.toISOString()).run();
    const buyer = await login('ac@w.example', 'wholesale');
    for (const [m, p] of ROUTES) {
      for (const cookie of [null, 'sid_owner=garbage', buyer, buyer.replace('sid_buyer', 'sid_owner')]) {
        const r = await rq(m, p, m === 'POST' ? {} : undefined, cookie);
        expect(r.status, `${m} ${p} with ${cookie}`).toBe(401);
      }
    }
  });
  it('admin responses are never cached', async () => {
    expect((await get('/admin/orders')).headers.get('cache-control')).toBe('no-store');
    expect((await get('/admin/catalog')).headers.get('cache-control')).toBe('no-store');
  });
});

describe('W6 orders', () => {
  it('lists and filters orders newest first, with items and payment attempts', async () => {
    const a = await placeOrder();
    const b = await placeOrder({}, false);
    const all = await j<any[]>(await get('/admin/orders'));
    expect(all.map((o) => o.id)).toEqual([b.id, a.id]);
    expect(all[1].items).toHaveLength(1);
    expect(all[1].paymentAttempts.map((p: any) => p.status)).toEqual(['created', 'captured']);
    expect((await j<any[]>(await get('/admin/orders?status=paid'))).map((o) => o.id)).toEqual([a.id]);
    expect((await j<any[]>(await get('/admin/orders?status=pending_payment'))).map((o) => o.id)).toEqual([b.id]);
    expect((await get('/admin/orders?status=bogus')).status).toBe(400);
    expect((await j<any>(await get(`/admin/orders/${a.id}`))).publicCode).toBe(a.publicCode);
    expect((await get('/admin/orders/nope')).status).toBe(404);
  });

  it('walks paid -> packed -> shipped -> delivered, refuses skipping steps and refuses setting "paid" by hand', async () => {
    const o = await placeOrder();
    expect((await post(`/admin/orders/${o.id}/transition`, { status: 'delivered' })).status).toBeGreaterThanOrEqual(400);
    expect((await post(`/admin/orders/${o.id}/transition`, { status: 'paid' })).status).toBe(400);
    expect((await post(`/admin/orders/${o.id}/ship`, { courierName: 'X', trackingId: '1' })).status).toBeGreaterThanOrEqual(400); // not packed yet
    expect((await j(await post(`/admin/orders/${o.id}/transition`, { status: 'packed' }))).status).toBe('packed');
    const shipped = await j<any>(await post(`/admin/orders/${o.id}/ship`, { courierName: 'Delhivery', trackingId: 'AWB123', weightG: 500 }));
    expect(shipped).toMatchObject({ status: 'shipped', courierName: 'Delhivery', trackingId: 'AWB123', shipWeightG: 500 });
    expect((await j(await post(`/admin/orders/${o.id}/transition`, { status: 'delivered' }))).status).toBe('delivered');
    expect((await post(`/admin/orders/${o.id}/transition`, { status: 'cancelled' })).status).toBeGreaterThanOrEqual(400);
    const log = (await j<any>(await get('/admin/audit'))).audit.map((a: any) => a.action);
    expect(log).toEqual(expect.arrayContaining(['order:packed', 'order:shipped', 'order:delivered']));
  });

  it('shipping details: link must be https, a courier template builds the tracking link, courier orders need an AWB', async () => {
    const o = await placeOrder({ mode: 'courier', pincode: '560001', stateCode: '29', addressLine1: '1 MG Road, Bengaluru', lines: [{ skuId: 'sku-ab-1000', qty: 3 }] });
    await post(`/admin/orders/${o.id}/transition`, { status: 'packed' });
    expect((await post(`/admin/orders/${o.id}/ship`, { courierName: 'Delhivery', trackingId: '' })).status).toBe(400);
    expect((await post(`/admin/orders/${o.id}/ship`, { courierName: 'Delhivery', trackingId: 'A1', trackingUrl: 'javascript:alert(1)' })).status).toBe(400);
    const s = await j<any>(await post(`/admin/orders/${o.id}/ship`, { courierName: clientConfig.shipping.couriers[0]!.name, trackingId: 'AB 12' }));
    expect(s.trackingUrl).toBe(clientConfig.shipping.couriers[0]!.trackingUrlTemplate.replace('{awb}', 'AB%2012'));
  });

  it('cancelling a paid order puts the packs back and returns the coupon use; a later refund does not restock again', async () => {
    const o = await placeOrder({ lines: [{ skuId: 'sku-ab-1000', qty: 2 }], couponCode: 'NAMKEEN10' });
    expect(await stock('sku-ab-1000')).toBe(23);
    const used = (await one<{ u: number }>("select used_count u from coupons where code = 'NAMKEEN10'"))!.u;
    expect((await j(await post(`/admin/orders/${o.id}/transition`, { status: 'cancelled', reason: 'customer asked' }))).status).toBe('cancelled');
    expect(await stock('sku-ab-1000')).toBe(25);
    expect((await one<{ u: number }>("select used_count u from coupons where code = 'NAMKEEN10'"))!.u).toBe(used - 1);
    const r = await j<any>(await post(`/admin/orders/${o.id}/transition`, { status: 'refunded' }));
    expect(r).toMatchObject({ status: 'refunded', paymentStatus: 'refunded' });
    expect(await stock('sku-ab-1000')).toBe(25);
    expect((await one<{ u: number }>("select used_count u from coupons where code = 'NAMKEEN10'"))!.u).toBe(used - 1);
  });

  it('a shipped order that is refunded is not restocked (the goods left)', async () => {
    const o = await placeOrder();
    await post(`/admin/orders/${o.id}/transition`, { status: 'packed' });
    await post(`/admin/orders/${o.id}/ship`, { courierName: 'Self', trackingId: 'T1' });
    await post(`/admin/orders/${o.id}/transition`, { status: 'refunded' });
    expect(await stock('sku-ab-200')).toBe(63);
  });

  it('cancelling an unpaid order releases its hold', async () => {
    const o = await placeOrder({ lines: [{ skuId: 'sku-km-500', qty: 4 }] }, false);
    expect(await count('reservations', 'released_at is null')).toBe(1);
    await post(`/admin/orders/${o.id}/transition`, { status: 'cancelled' });
    expect(await count('reservations', 'released_at is null')).toBe(0);
    expect(await stock('sku-km-500')).toBe(4);
  });

  it('two owners cancelling at once: one wins, stock is restored once', async () => {
    const o = await placeOrder();
    const rs = await Promise.all([post(`/admin/orders/${o.id}/transition`, { status: 'cancelled' }), post(`/admin/orders/${o.id}/transition`, { status: 'cancelled' })]);
    expect(rs.map((r) => r.status).filter((s) => s === 200)).toHaveLength(1);
    expect(await stock('sku-ab-200')).toBe(65);
    expect(await count('audit_log', "action = 'order:cancelled'")).toBe(1);
  });

  it('resolving an amount mismatch pays the order (stock, invoice) and clears the flag; a clean order has nothing to resolve', async () => {
    const r = await rq('POST', '/orders', orderBody(), null, { 'idempotency-key': 'mismatch-test-1' });
    const o = await j<any>(r);
    const raw = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_MISMATCH01', order_id: o.razorpayOrderId, amount: o.total - 500, status: 'captured' } } } });
    await rq('POST', '/webhooks/razorpay', raw, null, { 'x-razorpay-signature': await hmacHex('local-razorpay-webhook-secret', raw), 'x-razorpay-event-id': 'evt_mm1' });
    expect((await j<any>(await get(`/admin/orders/${o.id}`))).amountMismatchFlag).toBe(true);
    expect(await stock('sku-ab-200')).toBe(65);
    const fixed = await j<any>(await post(`/admin/orders/${o.id}/resolve-mismatch`, {}));
    expect(fixed).toMatchObject({ status: 'paid', paymentStatus: 'captured', amountMismatchFlag: false, invoiceNo: 'BHN/26-27/00001' });
    expect(await stock('sku-ab-200')).toBe(63);
    expect((await post(`/admin/orders/${o.id}/resolve-mismatch`, {})).status).toBe(400);
  });
});

describe('W6 products, SKUs and CSV', () => {
  it('admin catalog shows drafts and wholesale prices; the public catalog never does', async () => {
    const cat = await j<any>(await get('/admin/catalog'));
    expect(cat.skus.some((s: any) => s.wholesalePricePaise)).toBe(true);
    expect(cat.categories.length).toBeGreaterThan(0);
    const pub = await (await get('/catalog', null)).text();
    expect(pub).not.toContain('wholesalePricePaise');
  });

  it('a new product starts as a draft, is hidden from the public until activated, and the slug cannot be reused', async () => {
    const cat = await j<any>(await get('/admin/catalog'));
    const p = await j<any>(await post('/admin/products', { categoryId: cat.categories[0].id, name: 'Test Chivda', hsnCode: '21069099', gstRate: 12, shelfLifeDays: 90 }));
    expect(p).toMatchObject({ slug: 'test-chivda', status: 'draft' });
    expect((await get('/products/test-chivda', null)).status).toBe(404);
    const dup = await post('/admin/products', { categoryId: cat.categories[0].id, name: 'Other', slug: 'test-chivda', hsnCode: '21069099', gstRate: 12, shelfLifeDays: 90 });
    expect(dup.status).toBe(400);
    expect((await j<any>(dup)).error.field).toBe('slug');
    expect((await post('/admin/products', { categoryId: 'nope', name: 'Bad', hsnCode: '21069099', gstRate: 12, shelfLifeDays: 90 })).status).toBe(400);
    expect((await post('/admin/products', { name: 'Missing parts' })).status).toBe(400);
    expect((await post('/admin/products', { categoryId: cat.categories[0].id, name: 'Bad GST', hsnCode: '21069099', gstRate: 13, shelfLifeDays: 90 })).status).toBe(400);
    const sku = await j<any>(await post('/admin/skus', { productId: p.id, skuCode: 'TST-200', packLabel: '200 g', netWeightG: 200, shipWeightG: 230, mrpPaise: 10000, retailPricePaise: 9000, stockQty: 10, status: 'active' }));
    expect(sku).toMatchObject({ skuCode: 'TST-200', status: 'active', stockQty: 10 });
    await post('/admin/products', { id: p.id, status: 'active' });
    const pub = await j<any>(await get('/products/test-chivda', null));
    expect(pub.skus[0].retailPricePaise).toBe(9000);
  });

  it('renaming a slug keeps the old address working as a redirect', async () => {
    const id = (await one<{ id: string }>("select id from products where slug = 'aloo-bhujia'"))!.id;
    const res = await post('/admin/products', { id, slug: 'aloo-bhujia-special' });
    expect(res.status).toBe(200);
    const redirected = await j<any>(await get('/products/aloo-bhujia', null));
    expect(redirected).toMatchObject({ redirectedFrom: 'aloo-bhujia' });
    expect(redirected.product.slug).toBe('aloo-bhujia-special');
    await post('/admin/products', { id, slug: 'aloo-bhujia' }); // rename back
    expect((await j<any>(await get('/products/aloo-bhujia-special', null))).redirectedFrom).toBe('aloo-bhujia-special');
  });

  it('SKU rules: price changes are logged, retail <= MRP, wholesale <= retail, codes unique, codes lock once ordered', async () => {
    const sku = (await j<any>(await get('/admin/catalog'))).skus.find((s: any) => s.id === 'sku-ab-200');
    expect((await j<any>(await post('/admin/skus', { id: sku.id, retailPricePaise: sku.retailPricePaise + 100 }))).retailPricePaise).toBe(sku.retailPricePaise + 100);
    expect((await j<any>(await get('/admin/audit'))).priceLog[0]).toMatchObject({ skuCode: sku.skuCode, oldRetailPaise: sku.retailPricePaise, newRetailPaise: sku.retailPricePaise + 100 });
    expect((await post('/admin/skus', { id: sku.id, retailPricePaise: sku.mrpPaise + 1 })).status).toBe(400);
    expect((await post('/admin/skus', { id: sku.id, wholesalePricePaise: sku.retailPricePaise + 500 })).status).toBe(400);
    expect((await post('/admin/skus', { productId: sku.productId, skuCode: sku.skuCode, packLabel: 'x', netWeightG: 1, shipWeightG: 1, mrpPaise: 100, retailPricePaise: 100 })).status).toBe(400);
    expect((await post('/admin/skus', { id: 'nope', stockQty: 1 })).status).toBe(404);
    await post('/admin/skus', { id: sku.id, retailPricePaise: sku.retailPricePaise }); // restore
    await placeOrder();
    const locked = await post('/admin/skus', { id: sku.id, skuCode: 'RENAMED-1' });
    expect(locked.status).toBe(403);
    expect((await post('/admin/skus', { id: sku.id, skuCode: sku.skuCode, stockQty: 40 })).status).toBe(200);
    expect(await stock('sku-ab-200')).toBe(40);
    expect((await post('/admin/skus', { id: sku.id, productId: 'other' })).status).toBe(400);
  });

  it('price tiers are replaced as a set and stay private', async () => {
    const r = await j<any>(await post('/admin/skus', { id: 'sku-ab-200', tiers: [{ minQty: 20, pricePaise: 6543 }, { minQty: 50, pricePaise: 6012 }] }));
    expect(r.tiers).toHaveLength(2);
    expect((await post('/admin/skus', { id: 'sku-ab-200', tiers: [{ minQty: 5, pricePaise: 100 }, { minQty: 5, pricePaise: 90 }] })).status).toBe(400);
    expect(await count('price_tiers', "sku_id = 'sku-ab-200'")).toBe(2);
    expect(await (await get('/catalog', null)).text()).not.toContain('6543');
  });

  const row = (over: Record<string, unknown> = {}) => ({ product_slug: 'csv-sev', product_name: 'CSV Sev', category_slug: 'csv-things', veg: '1', hsn_code: '21069099', gst_rate: '12', shelf_life_days: '60', ingredients: 'Besan, oil', sku_code: 'CSV-200', pack_label: '200 g', net_weight_g: '200', ship_weight_g: '230', mrp_rupees: '100', retail_rupees: '90', wholesale_rupees: '70', wholesale_moq: '10', stock_qty: '15', status: 'active', ...over });
  it('CSV check reports each bad row; commit is all-or-nothing', async () => {
    const bad = [row(), row({ sku_code: 'CSV-500', gst_rate: '13' }), row({ sku_code: 'CSV-1000', retail_rupees: '120' }), row()];
    const d = await j<any>(await post('/admin/csv/dry-run', { rows: bad }));
    expect(d.ok).toBe(false);
    expect(d.errors.map((e: any) => e.row)).toEqual([2, 3, 4]);
    expect(d.validCount).toBe(1);
    const c = await post('/admin/csv/commit', { rows: bad });
    expect(c.status).toBe(400);
    expect(await count('skus', "sku_code like 'CSV-%'")).toBe(0);
    expect(await count('categories', "slug = 'csv-things'")).toBe(0);
    expect((await post('/admin/csv/commit', { rows: [] })).status).toBe(400);
    expect((await post('/admin/csv/dry-run', { rows: Array.from({ length: 201 }, () => row()) })).status).toBe(400);
  });
  it('CSV commit creates category, product and SKUs, and a second import updates prices (with a price log) without duplicating', async () => {
    const ok = await j<any>(await post('/admin/csv/commit', { rows: [row(), row({ sku_code: 'CSV-500', pack_label: '500 g', net_weight_g: '500', ship_weight_g: '540', mrp_rupees: '220', retail_rupees: '200' })] }));
    expect(ok.imported).toBe(2);
    expect(await count('categories', "slug = 'csv-things'")).toBe(1);
    expect(await count('products', "slug = 'csv-sev'")).toBe(1);
    expect(await count('skus', "sku_code like 'CSV-%'")).toBe(2);
    await post('/admin/csv/commit', { rows: [row({ retail_rupees: '95', stock_qty: '30' })] });
    expect(await count('products', "slug = 'csv-sev'")).toBe(1);
    expect(await count('skus', "sku_code = 'CSV-200'")).toBe(1);
    expect((await one<{ p: number; s: number }>("select retail_price_paise p, stock_qty s from skus where sku_code = 'CSV-200'"))).toEqual({ p: 9500, s: 30 });
    expect((await j<any>(await get('/admin/audit'))).priceLog[0]).toMatchObject({ skuCode: 'CSV-200', oldRetailPaise: 9000, newRetailPaise: 9500 });
  });
});

describe('W6 buyers and quotes', () => {
  const insertBuyer = (id: string, email: string, status: string | null = 'pending', gstin = '36AABCU9603R1ZO') =>
    t.DB.prepare("insert or replace into customers (id, name, phone, email, buyer_type, business_name, gstin, state_code, address, wholesale_status, created_at) values (?, 'Ravi', '9876500001', ?, 'wholesale', 'Sri Sai', ?, '36', 'Begum Bazaar Hyderabad', ?, ?)").bind(id, email, gstin, status, T0.toISOString()).run();

  it('approve and reject change what the buyer can see on their next request', async () => {
    await insertBuyer('cust_b1', 'b1@w.example');
    expect((await j<any[]>(await get('/admin/buyers'))).find((b) => b.id === 'cust_b1').wholesaleStatus).toBe('pending');
    const buyerCookie = await login('b1@w.example', 'wholesale');
    expect(await (await rq('GET', '/catalog', undefined, buyerCookie)).text()).not.toContain('wholesalePricePaise');
    expect((await j<any>(await post('/admin/buyers/cust_b1/approve', {}))).wholesaleStatus).toBe('approved');
    expect(await (await rq('GET', '/catalog', undefined, buyerCookie)).text()).toContain('wholesalePricePaise');
    expect((await post('/admin/buyers/cust_b1/reject', { reason: '' })).status).toBe(400);
    const rej = await j<any>(await post('/admin/buyers/cust_b1/reject', { reason: 'GSTIN not matching' }));
    expect(rej).toMatchObject({ wholesaleStatus: 'rejected', rejectReason: 'GSTIN not matching' });
    expect(await (await rq('GET', '/catalog', undefined, buyerCookie)).text()).not.toContain('wholesalePricePaise');
    expect((await post('/admin/buyers/cust_nope/approve', {})).status).toBe(404);
    expect(await count('audit_log', "action like 'wholesale:%'")).toBe(2);
  });
  it('a buyer without a GSTIN cannot be approved', async () => {
    await insertBuyer('cust_b2', 'b2@w.example', 'pending', '');
    expect((await post('/admin/buyers/cust_b2/approve', {})).status).toBe(400);
  });

  it('public quote request: server fills in names and codes, validates SKUs, is rate limited; owner can reply', async () => {
    const body = { name: 'Priya Stores', phone: '9876543210', email: 'p@stores.example', items: [{ skuId: 'sku-ab-200', qty: 100 }], message: 'Need monthly supply' };
    const r = await rq('POST', '/wholesale/quotes', body, null);
    expect(r.status).toBe(201);
    const q = await j<any>(r);
    expect(q).toMatchObject({ status: 'new', items: [{ skuId: 'sku-ab-200', skuCode: expect.any(String), name: expect.stringContaining('Aloo'), qty: 100 }] });
    expect((await rq('POST', '/wholesale/quotes', { ...body, items: [{ skuId: 'nope', qty: 1 }] }, null)).status).toBe(400);
    expect((await rq('POST', '/wholesale/quotes', { ...body, phone: '123' }, null)).status).toBe(400);
    expect((await rq('POST', '/wholesale/quotes', { ...body, items: [] }, null)).status).toBe(400);
    expect((await j<any[]>(await get('/admin/quotes')))[0].id).toBe(q.id);
    const u = await j<any>(await post(`/admin/quotes/${q.id}`, { status: 'replied', replyNote: 'Sent price list' }));
    expect(u).toMatchObject({ status: 'replied', replyNote: 'Sent price list' });
    expect((await post('/admin/quotes/nope', { status: 'closed', replyNote: '' })).status).toBe(404);
    expect((await post(`/admin/quotes/${q.id}`, { status: 'weird', replyNote: '' })).status).toBe(400);
    for (let i = 0; i < 6; i++) await rq('POST', '/wholesale/quotes', body, null, { 'cf-connecting-ip': '5.5.5.5' });
    expect((await rq('POST', '/wholesale/quotes', body, null, { 'cf-connecting-ip': '5.5.5.5' })).status).toBe(429);
  });
});

describe('W6 settings, zones, rates, coupons, shop switch', () => {
  const coupon = (over: Record<string, unknown> = {}) => ({ code: 'diwali20', type: 'percent', value: 20, maxDiscountPaise: 20000, minOrderPaise: 50000, validFromIso: '2026-11-01T00:00:00+05:30', validToIso: '2026-12-31T23:59:59+05:30', maxUses: 100, active: true, ...over });
  it('coupon upsert uppercases the code, validates, and never lets the client change the used count', async () => {
    const list = await j<any[]>(await post('/admin/coupons', coupon()));
    expect(list.find((c) => c.code === 'DIWALI20')).toMatchObject({ value: 20, usedCount: 0 });
    await t.DB.prepare("update coupons set used_count = 7 where code = 'DIWALI20'").run();
    const again = await j<any[]>(await post('/admin/coupons', { ...coupon({ value: 25 }), usedCount: 0 }));
    expect(again.find((c) => c.code === 'DIWALI20')).toMatchObject({ value: 25, usedCount: 7 });
    expect((await post('/admin/coupons', coupon({ value: 150 }))).status).toBe(400);
    expect((await post('/admin/coupons', coupon({ validToIso: '2026-10-01T00:00:00+05:30' }))).status).toBe(400);
    expect((await post('/admin/coupons', coupon({ code: 'x' }))).status).toBe(400);
    expect((await j<any[]>(await get('/admin/coupons'))).length).toBeGreaterThan(2);
    expect(await (await get('/catalog', null)).text()).not.toContain('DIWALI20');
  });

  it('editing zones changes serviceability at once; a pincode in two zones is refused', async () => {
    const zones = structuredClone(clientConfig.zones);
    expect((await j<any>(await get('/serviceability?pincode=560001', null))).mode).toBe('courier');
    zones[0]!.pincodes = [...zones[0]!.pincodes, '560001'];
    const cfg = await j<any>(await post('/admin/zones', { zones }));
    expect(cfg.zones[0].pincodes).toContain('560001');
    expect((await j<any>(await get('/serviceability?pincode=560001', null))).mode).toBe('local');
    expect(await count('zone_pincodes', "pincode = '560001'")).toBe(1);
    const dup = structuredClone(zones);
    dup[1]!.pincodes = [...dup[1]!.pincodes, '560001'];
    expect((await post('/admin/zones', { zones: dup })).status).toBe(400);
    expect((await j<any>(await get('/serviceability?pincode=560001', null))).mode).toBe('local'); // the failed save changed nothing
    expect((await post('/admin/zones', { zones: [{ ...zones[0], pincodes: ['12'] }] })).status).toBe(400);
    await post('/admin/zones', { zones: clientConfig.zones });
  });

  it('editing shipping slabs changes the courier fee in quotes; overlapping slabs are refused', async () => {
    const q = async () => j<any>(await rq('POST', '/cart/quote', { lines: [{ skuId: 'sku-ab-200', qty: 1 }], mode: 'courier', pincode: '560001', stateCode: '29' }, null));
    const before = (await q()).shipping;
    const rates = structuredClone(clientConfig.shippingRates).map((r) => ({ ...r, feePaise: r.feePaise + 1000, freeAbovePaise: null }));
    await post('/admin/shipping-rates', { rates });
    expect((await q()).shipping).toBe(before + 1000);
    const overlap = [rates[0]!, { ...rates[0]!, id: 'dup-slab', minWeightG: rates[0]!.minWeightG + 1 }];
    expect((await post('/admin/shipping-rates', { rates: overlap })).status).toBe(400);
    expect((await q()).shipping).toBe(before + 1000);
    await post('/admin/shipping-rates', { rates: clientConfig.shippingRates });
    expect((await q()).shipping).toBe(before);
  });

  it('settings: only maintenance, dispatch days and WhatsApp number are editable; anything else is ignored', async () => {
    const cfg = await j<any>(await post('/admin/settings', { dispatchDays: 5, whatsapp: { number: '919999900000', enabled: false }, adminAllowlist: ['evil@x.com'], codMaxPaise: 1 }));
    expect(cfg.dispatchDays).toBe(5);
    expect(cfg.whatsapp.number).toBe('919999900000');
    expect(cfg.whatsapp.enabled).toBe(clientConfig.whatsapp.enabled);
    expect(cfg.adminAllowlist).toEqual(clientConfig.adminAllowlist);
    expect(cfg.codMaxPaise).toBe(clientConfig.codMaxPaise);
    expect((await j<any>(await get('/config/public', null))).dispatchDays).toBe(5);
    expect((await post('/admin/settings', { dispatchDays: 99 })).status).toBe(400);
    expect((await post('/admin/settings', { whatsapp: { number: '1' } })).status).toBe(400);
  });

  it('shop switch: closed blocks quotes and orders, busy shows a note, auto follows the hours; it is public without admin details', async () => {
    const body = { lines: [{ skuId: 'sku-ab-200', qty: 1 }], mode: 'pickup', stateCode: '36' };
    await post('/admin/shop-switch', { status: 'closed', note: 'Stock count today' });
    const s = await j<any>(await get('/shop-status', null));
    expect(s.status).toBe('closed');
    expect(s.reason).toContain('Stock count');
    expect((await j<any>(await rq('POST', '/cart/quote', body, null))).errors.map((e: any) => e.code)).toContain('SHOP_CLOSED');
    expect((await rq('POST', '/orders', orderBody(), null, { 'idempotency-key': 'closed-shop-1' })).status).toBeGreaterThanOrEqual(400);
    expect(await count('orders')).toBe(0);
    await post('/admin/shop-switch', { status: 'busy', busyMinutes: 30, note: 'Festival rush' });
    expect((await j<any>(await get('/shop-status', null))).status).toBe('busy');
    await post('/admin/shop-switch', { status: 'auto' });
    expect((await j<any>(await get('/shop-status', null))).status).toBe('open');
    expect((await post('/admin/shop-switch', { status: 'asleep' })).status).toBe(400);
  });

  it('reports count only paid-and-after orders, in IST days', async () => {
    await placeOrder({ lines: [{ skuId: 'sku-ab-1000', qty: 2 }] });
    await placeOrder({ lines: [{ skuId: 'sku-ab-200', qty: 3 }] });
    await placeOrder({}, false); // unpaid: not revenue
    const cancelled = await placeOrder();
    await post(`/admin/orders/${cancelled.id}/transition`, { status: 'cancelled' });
    const r = await j<any>(await get('/admin/reports'));
    const paid = await one<{ n: number; t: number }>("select count(*) n, sum(total) t from orders where status = 'paid'");
    expect(r.todayOrders).toBe(2);
    expect(r.todayRevenuePaise).toBe(paid!.t);
    expect(r.sevenDayRevenuePaise).toBe(paid!.t);
    expect(r.thirtyDayRevenuePaise).toBe(paid!.t);
    expect(r.topSkus[0].qty).toBeGreaterThan(0);
    expect(r.topSkus.map((s: any) => s.skuCode)).toHaveLength(2);
    clock = new Date(T0.getTime() + 2 * 86_400_000);
    const later = await login(OWNER, 'admin');
    expect((await j<any>(await get('/admin/reports', later))).todayOrders).toBe(0);
  });

  it('audit lists who did what; the export is a download with data but no sessions or login codes', async () => {
    await post('/admin/shop-switch', { status: 'open' });
    const a = await j<any>(await get('/admin/audit'));
    expect(a.audit[0]).toMatchObject({ actor: OWNER, action: 'shop:switch' });
    const e = await get('/admin/export');
    expect(e.headers.get('content-disposition')).toContain('store-backup-2026-11-24.json');
    const snap = JSON.parse(await e.text());
    expect(Object.keys(snap)).toEqual(expect.arrayContaining(['orders', 'skus', 'customers', 'audit_log', 'exportedAt']));
    expect(Object.keys(snap)).not.toEqual(expect.arrayContaining(['sessions']));
    expect(Object.keys(snap)).not.toEqual(expect.arrayContaining(['otp']));
    expect(snap.skus.length).toBeGreaterThan(5);
    expect(await count('audit_log', "action = 'backup:export'")).toBe(1);
  });
});
