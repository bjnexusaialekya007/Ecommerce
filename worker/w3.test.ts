import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED_COUPONS, SEED_PRODUCTS, SEED_SKUS, SEED_TIERS } from '../src/api/mock/seed';
import { clientConfig } from '../src/config/client.config';
import { getShopStatus } from '../src/shared/calendar';
import { computeQuote } from '../src/shared/quote';
import { runAllQuoteCases } from '../src/shared/quoteCases';
import { createApp } from './index';
import { createTestDb, type TestDb } from './test/d1';

const OPEN_NOW = new Date('2026-11-24T06:30:00.000Z'); // Tuesday 12:00 IST
const SUNDAY = new Date('2026-11-22T06:30:00.000Z'); // weekly off
let t: TestDb;
const app = createApp(undefined, { now: () => OPEN_NOW });
const sundayApp = createApp(undefined, { now: () => SUNDAY });

const get = (path: string, a = app) => a.request(`http://x.test/api${path}`, {}, t.env);
const post = (path: string, body: unknown, a = app) =>
  a.request(`http://x.test/api${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://x.test' }, body: JSON.stringify(body) }, t.env);

beforeAll(async () => { t = await createTestDb(); }, 60_000);
afterAll(async () => t?.dispose());

const direct = (input: { lines: { skuId: string; qty: number }[]; mode: 'local' | 'courier' | 'pickup'; pincode?: string; stateCode?: string; couponCode?: string; now?: Date }) =>
  JSON.parse(JSON.stringify(computeQuote({
    ...input, buyerType: 'retail', now: input.now ?? OPEN_NOW, config: clientConfig,
    catalog: { products: SEED_PRODUCTS, skus: SEED_SKUS, tiers: SEED_TIERS, coupons: SEED_COUPONS }, sessionApprovedWholesale: false,
  })));

const localPin = clientConfig.zones[0]!.pincodes[0]!;
const BIG = [{ skuId: 'sku-ab-1000', qty: 8 }, { skuId: 'sku-rs-1000', qty: 6 }];
const QUOTE_CASES: Array<[string, Parameters<typeof direct>[0]]> = [
  ['retail pickup, one pack, intra-state', { lines: [{ skuId: 'sku-ab-200', qty: 1 }], mode: 'pickup', stateCode: '36' }],
  ['courier inter-state (IGST), two lines', { lines: [{ skuId: 'sku-ab-200', qty: 2 }, { skuId: 'sku-bm-500', qty: 1 }], mode: 'courier', pincode: '560001', stateCode: '29' }],
  ['local zone delivery', { lines: [{ skuId: 'sku-rs-500', qty: 2 }], mode: 'local', pincode: localPin, stateCode: '36' }],
  ['courier above the free-shipping threshold', { lines: BIG, mode: 'courier', pincode: '110001', stateCode: '07' }],
  ['percent coupon', { lines: BIG, mode: 'courier', pincode: '400001', stateCode: '27', couponCode: 'NAMKEEN10' }],
  ['fixed coupon', { lines: [{ skuId: 'sku-ab-1000', qty: 1 }], mode: 'pickup', stateCode: '36', couponCode: 'FLAT50' }],
  ['coupon below its minimum order', { lines: [{ skuId: 'sku-kb-200', qty: 1 }], mode: 'pickup', stateCode: '36', couponCode: 'NAMKEEN10' }],
  ['unknown coupon', { lines: [{ skuId: 'sku-kb-200', qty: 1 }], mode: 'pickup', stateCode: '36', couponCode: 'NOPE' }],
  ['more than the stock', { lines: [{ skuId: 'sku-km-500', qty: 9 }], mode: 'pickup', stateCode: '36' }],
  ['sold-out SKU', { lines: [{ skuId: 'sku-kb-500', qty: 1 }], mode: 'pickup', stateCode: '36' }],
  ['above the per-order maximum', { lines: [{ skuId: 'sku-ab-200', qty: 500 }], mode: 'pickup', stateCode: '36' }],
  ['unknown SKU id', { lines: [{ skuId: 'sku-does-not-exist', qty: 1 }], mode: 'pickup', stateCode: '36' }],
  ['local mode with a pincode outside every zone', { lines: [{ skuId: 'sku-ab-200', qty: 3 }], mode: 'local', pincode: '560001', stateCode: '29' }],
  ['shop closed on the weekly off day', { lines: [{ skuId: 'sku-ab-200', qty: 1 }], mode: 'pickup', stateCode: '36', now: SUNDAY }],
];

describe('W3 quote endpoint equals the shared engine', () => {
  for (const [name, input] of QUOTE_CASES) {
    it(`matches to the paisa: ${name}`, async () => {
      const { now: _now, ...body } = input;
      const a = input.now === SUNDAY ? sundayApp : app;
      const res = await post('/cart/quote', body, a);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(direct(input));
    });
  }

  it('the shared engine own self-test cases still all pass inside the Worker test run', () => {
    const results = runAllQuoteCases();
    expect(results.length).toBeGreaterThan(5);
    expect(results.filter((r) => !r.passed)).toEqual([]);
  });

  it('ignores any price, total or tax sent by the client', async () => {
    const base = { lines: [{ skuId: 'sku-ab-200', qty: 2 }], mode: 'pickup', stateCode: '36' };
    const honest = await (await post('/cart/quote', base)).json();
    const cheat = await (await post('/cart/quote', { ...base, unitPaise: 1, total: 1, subtotal: 1, tax: 0, lines: [{ skuId: 'sku-ab-200', qty: 2, unitPaise: 1, retailPricePaise: 1 }] })).json();
    expect(cheat).toEqual(honest);
  });

  it('a wholesale-only quote is not available to an anonymous visitor (retail price is used)', async () => {
    const q = (await (await post('/cart/quote', { lines: [{ skuId: 'sku-ab-200', qty: 25 }], mode: 'pickup', stateCode: '36' })).json()) as { lines: Array<{ unitPaise: number }> };
    expect(q.lines[0]!.unitPaise).toBe(9500);
  });

  it('rejects bad request bodies with the VALIDATION envelope', async () => {
    for (const body of [{}, { lines: [], mode: 'pickup' }, { lines: [{ skuId: 'sku-ab-200', qty: 0 }], mode: 'pickup' }, { lines: [{ skuId: 'sku-ab-200', qty: 1 }], mode: 'drone' }, { lines: [{ skuId: 'sku-ab-200', qty: 1 }], mode: 'courier', pincode: '12' }]) {
      const res = await post('/cart/quote', body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('VALIDATION');
    }
  });
});

describe('W3 catalog and products', () => {
  it('returns the active catalog, with no coupons and no wholesale data', async () => {
    const res = await get('/catalog');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('public');
    const j = (await res.json()) as { categories: unknown[]; products: Array<{ slug: string }>; skus: Array<Record<string, unknown>>; tiers: unknown[]; coupons: unknown[] };
    expect(j.products.length).toBe(SEED_PRODUCTS.length);
    expect(j.skus.length).toBe(SEED_SKUS.length);
    expect(j.tiers).toEqual([]);
    expect(j.coupons).toEqual([]);
    for (const s of j.skus) {
      expect(s).not.toHaveProperty('wholesalePricePaise');
      expect(s).not.toHaveProperty('wholesaleMoq');
      expect(s).not.toHaveProperty('tiers');
    }
  });

  it('no public response contains a wholesale value, a coupon code or the admin allowlist (serialized grep)', async () => {
    const bodies: string[] = [];
    for (const path of ['/catalog', '/config/public', '/shop-status', `/serviceability?pincode=${localPin}`, ...SEED_PRODUCTS.map((p) => `/products/${p.slug}`)]) bodies.push(await (await get(path)).text());
    bodies.push(await (await post('/cart/quote', { lines: [{ skuId: 'sku-ab-200', qty: 30 }], mode: 'pickup', stateCode: '36' })).text());
    const all = bodies.join('\n');
    for (const s of SEED_SKUS) if (s.wholesalePricePaise) expect(all).not.toContain(`"wholesalePricePaise":${s.wholesalePricePaise}`);
    for (const key of ['wholesalePricePaise', 'wholesaleMoq', 'adminAllowlist', 'NAMKEEN10', 'FLAT50']) expect(all).not.toContain(key);
    for (const e of clientConfig.adminAllowlist) expect(all).not.toContain(e);
    for (const tier of SEED_TIERS) expect(all).not.toContain(tier.id);
  });

  it('only active products and SKUs are public; archived and draft stay hidden', async () => {
    await t.DB.prepare("update products set status='draft' where slug='kara-boondi'").run();
    await t.DB.prepare("update products set status='archived' where slug='butter-murukku'").run();
    await t.DB.prepare("update skus set status='draft' where id='sku-ab-500'").run();
    const j = (await (await get('/catalog')).json()) as { products: Array<{ slug: string }>; skus: Array<{ id: string; productId: string }> };
    const slugs = j.products.map((p) => p.slug);
    expect(slugs).not.toContain('kara-boondi');
    expect(slugs).not.toContain('butter-murukku');
    expect(j.skus.map((s) => s.id)).not.toContain('sku-ab-500');
    expect(j.skus.every((s) => j.products.some((p) => p.slug && SEED_PRODUCTS.find((x) => x.slug === p.slug)?.id === s.productId))).toBe(true);
    expect((await get('/products/kara-boondi')).status).toBe(404);
    expect((await get('/products/butter-murukku')).status).toBe(404);
    const q = (await (await post('/cart/quote', { lines: [{ skuId: 'sku-ab-500', qty: 1 }], mode: 'pickup', stateCode: '36' })).json()) as { ok: boolean };
    expect(q.ok).toBe(false);
    await t.DB.prepare("update products set status='active' where slug in ('kara-boondi','butter-murukku')").run();
    await t.DB.prepare("update skus set status='active' where id='sku-ab-500'").run();
  });

  it('GET /products/:slug returns product, category and SKUs; an old slug returns redirectedFrom', async () => {
    const ok = (await (await get('/products/aloo-bhujia')).json()) as { product: { slug: string; slugHistory: string[] }; category: { id: string } | null; skus: unknown[]; redirectedFrom?: string };
    expect(ok.product.slug).toBe('aloo-bhujia');
    expect(ok.product.slugHistory).toContain('classic-aloo-bhujia');
    expect(ok.category).not.toBeNull();
    expect(ok.skus.length).toBe(3);
    expect(ok.redirectedFrom).toBeUndefined();
    const old = (await (await get('/products/classic-aloo-bhujia')).json()) as { product: { slug: string }; redirectedFrom?: string };
    expect(old.product.slug).toBe('aloo-bhujia');
    expect(old.redirectedFrom).toBe('classic-aloo-bhujia');
  });

  it('unknown product is a NOT_FOUND envelope', async () => {
    const res = await get('/products/nope');
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('NOT_FOUND');
  });
});

describe('W3 shop status and serviceability', () => {
  it('shop-status follows the opening hours and the weekly off day', async () => {
    const cfgAuto = { ...clientConfig, shopStatusMode: 'auto' as const };
    await t.DB.prepare("update settings set value='auto' where key='shop_switch'").run();
    expect(await (await get('/shop-status')).json()).toEqual(JSON.parse(JSON.stringify(getShopStatus(cfgAuto, OPEN_NOW))));
    const closed = (await (await get('/shop-status', sundayApp)).json()) as { status: string };
    expect(closed.status).toBe('closed');
    await t.DB.prepare("update settings set value='config' where key='shop_switch'").run();
  });

  it('the owner switch in D1 overrides the hours and blocks quotes with SHOP_CLOSED', async () => {
    await t.DB.prepare("update settings set value='closed' where key='shop_switch'").run();
    await t.DB.prepare("insert or replace into settings (key, value, updated_at) values ('shop_note','Closed for stock count','x')").run();
    const s = (await (await get('/shop-status')).json()) as { status: string; reason: string };
    expect(s.status).toBe('closed');
    expect(s.reason).toContain('stock count');
    const q = (await (await post('/cart/quote', { lines: [{ skuId: 'sku-ab-200', qty: 1 }], mode: 'pickup', stateCode: '36' })).json()) as { ok: boolean; errors: Array<{ code: string }> };
    expect(q.ok).toBe(false);
    expect(q.errors.map((e) => e.code)).toContain('SHOP_CLOSED');
    await t.DB.prepare("update settings set value='config' where key='shop_switch'").run();
  });

  it('serviceability: local zone, courier, not serviceable, invalid', async () => {
    const local = (await (await get(`/serviceability?pincode=${localPin}`)).json()) as { serviceable: boolean; mode: string; zone: { feePaise: number }; dispatchBy: string };
    expect(local).toMatchObject({ serviceable: true, mode: 'local' });
    expect(local.zone.feePaise).toBe(clientConfig.zones[0]!.feePaise);
    expect(local.dispatchBy).toMatch(/^\d{4}-\d{2}-\d{2}/);
    expect(await (await get('/serviceability?pincode=560001')).json()).toMatchObject({ serviceable: true, mode: 'courier' });
    expect(await (await get('/serviceability?pincode=000000')).json()).toMatchObject({ serviceable: false, mode: null });
    for (const bad of ['', '12345', 'abcdef', '5600011']) {
      const r = await get(`/serviceability?pincode=${bad}`);
      expect(r.status).toBe(400);
      expect(((await r.json()) as { error: { field: string } }).error.field).toBe('pincode');
    }
  });

  it('zones edited in D1 take effect without a redeploy', async () => {
    await t.DB.prepare("insert into zone_pincodes (pincode, zone_id) values ('560099', ?)").bind(clientConfig.zones[0]!.id).run();
    await t.DB.prepare("update zones set pincodes_json = ? where id = ?").bind(JSON.stringify([...clientConfig.zones[0]!.pincodes, '560099']), clientConfig.zones[0]!.id).run();
    expect(await (await get('/serviceability?pincode=560099')).json()).toMatchObject({ mode: 'local' });
  });
});
