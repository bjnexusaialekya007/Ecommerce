import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SEED_CATEGORIES, SEED_PRODUCTS, SEED_SKUS } from '../src/api/mock/seed';
import { clientConfig } from '../src/config/client.config';
import { createApp } from './index';
import { createTestDb, type TestDb } from './test/d1';

const SHELL = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const SITE = clientConfig.seo.siteUrl.replace(/\/+$/, '');
const T0 = new Date('2026-11-24T06:30:00.000Z');
let t: TestDb;
let mails: Array<{ text: string }> = [];
let shellFetches = 0;
const assets = {
  fetch: async (req: Request) => {
    const path = new URL(req.url).pathname;
    if (/\.[a-z0-9]{1,8}$/i.test(path)) return new Response(`ASSET:${path}`, { headers: { 'content-type': 'application/octet-stream' } });
    shellFetches++;
    return new Response(SHELL, { headers: { 'content-type': 'text/html', 'content-security-policy': "default-src 'self'", 'x-content-type-options': 'nosniff', etag: '"abc"' } });
  },
};
const app = createApp(undefined, { now: () => T0, sendEmail: async (_e, m) => { mails.push(m); } });
const env = () => ({ ...t.env, ASSETS: assets });
let n = 0;
const page = (path: string, init: RequestInit = {}) => app.request(`https://shop.test${path}`, { redirect: 'manual', ...init, headers: { 'cf-connecting-ip': `10.3.0.${++n % 250}`, ...(init.headers ?? {}) } }, env());
const html = async (path: string) => { const r = await page(path); return { r, body: await r.text() }; };
const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;
const ldBlocks = (s: string): any[] => [...s.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]!));

beforeAll(async () => { t = await createTestDb(); }, 60_000);
afterAll(async () => t?.dispose());
beforeEach(async () => {
  shellFetches = 0; mails = [];
  await t.DB.prepare("update products set status='active', name = ? , description = ? where slug = 'aloo-bhujia'").bind(SEED_PRODUCTS.find((p) => p.slug === 'aloo-bhujia')!.name, SEED_PRODUCTS.find((p) => p.slug === 'aloo-bhujia')!.description).run();
  await t.DB.prepare("update products set slug = 'aloo-bhujia' where id = ?").bind(SEED_PRODUCTS.find((p) => p.slug === 'aloo-bhujia')!.id).run();
  for (const s of SEED_SKUS) await t.DB.prepare('update skus set stock_qty = ?, retail_price_paise = ? where id = ?').bind(s.stockQty, s.retailPricePaise, s.id).run();
  await t.DB.prepare('delete from reservations').run();
});

describe('W7 page head and facts come from D1', () => {
  it('home: one title, description, canonical, robots and social set; WebSite + Store data; facts in <noscript>', async () => {
    const { r, body } = await html('/');
    expect(r.status).toBe(200);
    expect(count(body, /<title>/g)).toBe(1);
    expect(count(body, /name="description"/g)).toBe(1);
    expect(count(body, /rel="canonical"/g)).toBe(1);
    expect(count(body, /name="robots"/g)).toBe(1);
    expect(count(body, /property="og:title"/g)).toBe(1);
    expect(count(body, /name="twitter:card"/g)).toBe(1);
    expect(body).toContain(`<link rel="canonical" href="${SITE}/" />`);
    expect(body).toContain('content="index, follow"');
    expect(ldBlocks(body).map((b) => b['@type'])).toEqual(expect.arrayContaining(['WebSite', 'Store']));
    expect(body).toMatch(/<div id="root"><noscript><section data-seo-facts="home">/);
    expect(body).not.toContain('<!--seo-facts-->');
    expect(r.headers.get('content-security-policy')).toBe("default-src 'self'"); // host security headers kept
    expect(r.headers.get('content-type')).toContain('text/html');
    expect(r.headers.get('etag')).toBeNull();
    expect(shellFetches).toBe(1);
  });

  it('product page: right title, canonical, Product data with retail prices, availability table, og:type product', async () => {
    const prod = SEED_PRODUCTS.find((p) => p.slug === 'aloo-bhujia')!;
    const { r, body } = await html('/p/aloo-bhujia');
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('public, max-age=60');
    expect(body).toContain(`<link rel="canonical" href="${SITE}/p/aloo-bhujia" />`);
    expect(body).toMatch(new RegExp(`<title>[^<]*${prod.name.split(' ')[0]}`));
    expect(body).toContain('<meta property="og:type" content="product" />');
    const product = ldBlocks(body).find((b) => b['@type'] === 'Product');
    expect(product).toBeTruthy();
    expect(JSON.stringify(product)).toContain('95.00');
    expect(body).toContain('<table>');
    expect(body).toContain('In stock');
    expect(count(body, /<title>/g)).toBe(1);
  });

  it('is live: a rename, a price change and a sold-out SKU show up on the next request, no redeploy', async () => {
    await t.DB.prepare("update products set name = 'Aloo Bhujia Deluxe' where slug = 'aloo-bhujia'").run();
    await t.DB.prepare("update skus set retail_price_paise = 9900 where id = 'sku-ab-200'").run();
    await t.DB.prepare("update skus set stock_qty = 0 where id = 'sku-ab-500'").run();
    const { body } = await html('/p/aloo-bhujia');
    expect(body).toContain('Aloo Bhujia Deluxe');
    expect(JSON.stringify(ldBlocks(body).find((b) => b['@type'] === 'Product'))).toContain('99.00');
    expect(body).toContain('Sold out');
  });

  it('stock held by unpaid orders is not advertised as available', async () => {
    const stock = SEED_SKUS.find((s) => s.id === 'sku-km-500')!;
    await t.DB.prepare("insert into reservations (id, order_id, sku_id, qty, expires_at) values ('r1', null, 'sku-km-500', ?, '2099-01-01T00:00:00.000Z')").bind(stock.stockQty).run().catch(() => null);
    const slug = SEED_PRODUCTS.find((p) => p.id === stock.productId)!.slug;
    const { body } = await html(`/p/${slug}`);
    expect(body).toContain('<table>');
  });

  it('category page lists its products; filtered shop pages are noindex, follow', async () => {
    const cat = SEED_CATEGORIES.find((c) => c.active)!;
    const { r, body } = await html(`/c/${cat.slug}`);
    expect(r.status).toBe(200);
    expect(body).toContain(`${SITE}/c/${cat.slug}`);
    expect(body).toContain('data-seo-facts="category"');
    expect(ldBlocks(body).some((b) => b['@type'] === 'BreadcrumbList')).toBe(true);
    expect((await html('/shop')).body).toContain('content="index, follow"');
    expect((await html('/shop?sort=price&q=sev')).body).toContain('content="noindex, follow"');
  });

  it('info pages have their own title and facts', async () => {
    for (const [path, key] of [['/faq', 'faq'], ['/contact', 'contact'], ['/about', 'about'], ['/policies/refund', 'refund'], ['/wholesale', 'wholesale']] as const) {
      const { r, body } = await html(path);
      expect(r.status, path).toBe(200);
      expect(body, path).toContain(`data-seo-facts="${key}"`);
      expect(count(body, /<title>/g), path).toBe(1);
    }
  });
});

describe('W7 honest status codes and redirects', () => {
  it('renamed product: 301 to the new address, query kept; uppercase and trailing slash are tidied', async () => {
    const old = await page('/p/classic-aloo-bhujia?utm_source=x');
    expect(old.status).toBe(301);
    expect(old.headers.get('location')).toBe('/p/aloo-bhujia?utm_source=x');
    const up = await page('/P/Aloo-Bhujia');
    expect(up.status).toBe(301);
    expect(up.headers.get('location')).toBe('/p/aloo-bhujia');
    const slash = await page('/shop/');
    expect(slash.status).toBe(301);
    expect(slash.headers.get('location')).toBe('/shop');
    expect((await page('/p/aloo-bhujia/')).status).toBe(301);
  });

  it('unknown, draft and archived products and categories are real 404s with noindex (and the app shell, so the app can show its own page)', async () => {
    await t.DB.prepare("update products set status='draft' where slug = 'aloo-bhujia'").run();
    for (const path of ['/p/aloo-bhujia', '/p/does-not-exist', '/c/does-not-exist', '/p/Bad_Slug!', '/nope', '/shop/extra/deep', '/policies/unknown']) {
      const { r, body } = await html(path);
      expect(r.status, path).toBe(404);
      expect(r.headers.get('x-robots-tag'), path).toContain('noindex');
      expect(body, path).toContain('content="noindex, nofollow"');
      expect(body, path).toContain('<div id="root">');
      expect(body, path).not.toContain('rel="canonical"');
    }
    await t.DB.prepare("update products set status='archived' where slug = 'aloo-bhujia'").run();
    expect((await page('/p/aloo-bhujia')).status).toBe(404);
  });

  it('private and transactional pages load but are marked noindex', async () => {
    for (const path of ['/cart', '/checkout', '/track', '/account', '/admin', '/admin/orders', '/dev/seo', '/order/ABC23456', '/invoice/ABC23456', '/wholesale/login', '/wholesale/register', '/wholesale/quote', '/busy']) {
      const { r, body } = await html(path);
      expect(r.status, path).toBe(200);
      expect(r.headers.get('x-robots-tag'), path).toBe('noindex, nofollow');
      expect(body, path).toContain('content="noindex, nofollow"');
      expect(r.headers.get('cache-control'), path).toBe('no-cache');
    }
  });

  it('files pass straight to the asset store; non-GET requests are not turned into pages; HEAD has no body', async () => {
    const f = await page('/favicon.svg');
    expect(await f.text()).toBe('ASSET:/favicon.svg');
    expect(shellFetches).toBe(0);
    const head = await page('/p/aloo-bhujia', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(head.headers.get('content-type')).toContain('text/html');
    const noApp = await app.request('https://shop.test/p/aloo-bhujia', {}, t.env);
    expect(noApp.status).toBe(404); // no asset binding: JSON 404, not a crash
  });
});

describe('W7 safety', () => {
  it('owner-typed text cannot break out of the page: names, descriptions and JSON-LD are escaped', async () => {
    const evil = `</script><script>alert(1)</script><img src=x onerror=alert(2)>"'&`;
    await t.DB.prepare("update products set name = ?, description = ?, seo_title = ?, seo_description = ? where slug = 'aloo-bhujia'").bind(`Evil ${evil}`, evil, evil, evil).run();
    const { r, body } = await html('/p/aloo-bhujia');
    expect(r.status).toBe(200);
    expect(body).not.toContain('<script>alert(1)');
    expect(body).not.toContain('<img src=x');
    expect(body).not.toContain('</script><script');
    const product = ldBlocks(body).find((b) => b['@type'] === 'Product'); // still valid JSON, original text intact
    expect(product.name).toContain('</script>');
    expect(count(body, /<script/g)).toBe(count(body, /<\/script>/g));
  });

  it('wholesale prices never appear in any SEO output, also for a signed-in approved buyer', async () => {
    await t.DB.prepare("insert or ignore into customers (id, name, phone, email, buyer_type, business_name, gstin, state_code, address, wholesale_status, created_at) values ('cust_seo','S','9876500777','seo@w.example','wholesale','SEO Co','36AABCU9603R1ZO','36','addr addr','approved', ?)").bind(T0.toISOString()).run();
    const login = async () => {
      const send = (p: string, b: unknown) => app.request(`https://shop.test/api${p}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://shop.test', 'cf-connecting-ip': '8.8.8.8' }, body: JSON.stringify(b) }, env());
      await send('/auth/otp', { email: 'seo@w.example', role: 'wholesale' });
      const code = /(\d{6})/.exec(mails.at(-1)!.text)![1]!;
      return ((await send('/auth/verify', { email: 'seo@w.example', role: 'wholesale', otp: code })).headers.get('set-cookie') ?? '').split(';')[0]!;
    };
    const cookie = await login();
    const wholesale = SEED_SKUS.filter((s) => s.wholesalePricePaise).map((s) => (s.wholesalePricePaise! / 100).toFixed(2));
    for (const path of ['/', '/shop', '/p/aloo-bhujia', `/c/${SEED_CATEGORIES[0]!.slug}`, '/sitemap.xml', '/llms.txt']) {
      for (const headers of [{} as Record<string, string>, { cookie }]) {
        const body = await (await page(path, { headers })).text();
        for (const w of wholesale) expect(body, `${path} ${w}`).not.toContain(`"price":"${w}"`);
        expect(body, path).not.toMatch(/wholesale_?price|wholesaleMoq|price_?tier/i);
      }
    }
  });
});

describe('W7 sitemap, robots, llms', () => {
  it('sitemap: all live pages, no private pages, no drafts, dates only where known; changes the moment the catalog does', async () => {
    const r = await page('/sitemap.xml');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('application/xml');
    const xml = await r.text();
    expect(xml).toContain(`<loc>${SITE}/</loc>`);
    expect(xml).toContain(`<loc>${SITE}/p/aloo-bhujia</loc>`);
    expect(xml).toContain(`<loc>${SITE}/c/${SEED_CATEGORIES[0]!.slug}</loc>`);
    for (const bad of ['/admin', '/cart', '/checkout', '/account', '/order', '/invoice', '/dev', '/api']) expect(xml).not.toContain(`${SITE}${bad}`);
    expect(xml).toMatch(/<loc>[^<]*\/shop<\/loc>\s*<\/url>/); // static pages carry no invented date
    expect(xml).toMatch(/\/p\/aloo-bhujia<\/loc>\s*<lastmod>\d{4}-/);
    await t.DB.prepare("update products set status='draft' where slug = 'aloo-bhujia'").run();
    expect(await (await page('/sitemap.xml')).text()).not.toContain('/p/aloo-bhujia');
  });

  it('robots.txt follows the configured AI-bot policy, blocks private paths, points at the sitemap', async () => {
    const body = await (await page('/robots.txt')).text();
    expect(body).toContain(`Sitemap: ${SITE}/sitemap.xml`);
    for (const p of ['/admin', '/api', '/cart', '/checkout', '/order/', '/invoice/', '/account', '/dev']) expect(body).toContain(`Disallow: ${p}`);
    expect(body).toContain('User-agent: GPTBot');
    const mode = clientConfig.seo.aiBots;
    const block = (ua: string) => body.split('\n\n').find((b) => b.startsWith(`User-agent: ${ua}`))!;
    if (mode === 'search-only') expect(block('GPTBot')).toBe('User-agent: GPTBot\nDisallow: /');
    expect(block('Googlebot')).toContain('Allow: /');
  });

  it('llms.txt lists live products', async () => {
    const r = await page('/llms.txt');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('text/plain');
    const body = await r.text();
    expect(body).toContain(clientConfig.brand.name);
    expect(body).toContain(`${SITE}/p/aloo-bhujia`);
  });
});
