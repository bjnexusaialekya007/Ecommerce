import { Hono, type Context } from 'hono';
import { renderSeo, type SeoRenderInput } from '../../src/seo/render';
import { generateLlmsTxt } from '../../src/seo/llms';
import { generateRobotsTxt } from '../../src/seo/robots';
import { generateSitemapXml } from '../../src/seo/sitemap';
import { getNow } from '../context';
import { getDb } from '../db';
import type { AppEnv } from '../env';
import { injectSeo } from '../seo/inject';
import { matchPage } from '../seo/routes';
import { loadCatalog, loadProductBySlug } from '../services/catalog';
import { loadEffectiveConfig } from '../services/config';

const noStoreText = (c: Context<AppEnv>, body: string, type: string, cache: string): Response => {
  c.header('cache-control', cache);
  return c.body(body, 200, { 'content-type': type });
};

export const seoFileRoutes = new Hono<AppEnv>()
  .get('/robots.txt', async (c) => noStoreText(c, generateRobotsTxt(await loadEffectiveConfig(getDb(c.env.DB))), 'text/plain; charset=utf-8', 'public, max-age=3600'))
  .get('/sitemap.xml', async (c) => {
    const db = getDb(c.env.DB);
    const [cfg, cat] = await Promise.all([loadEffectiveConfig(db), loadCatalog(db, false, getNow(c))]);
    return noStoreText(c, generateSitemapXml(cfg, cat.categories, cat.products), 'application/xml; charset=utf-8', 'public, max-age=3600');
  })
  .get('/llms.txt', async (c) => {
    const db = getDb(c.env.DB);
    const [cfg, cat] = await Promise.all([loadEffectiveConfig(db), loadCatalog(db, false, getNow(c))]);
    if (!cfg.features.llmsTxt) return c.notFound();
    return noStoreText(c, generateLlmsTxt(cfg, cat.categories, cat.products), 'text/plain; charset=utf-8', 'public, max-age=3600');
  });

/**
 * Every store page: the SPA shell with this page's real title, description, canonical, robots, social tags,
 * JSON-LD and plain-HTML facts taken from D1 at request time, and an honest status (301 for renamed products, 404 for unknown pages).
 * Public data only: wholesale prices are never loaded here.
 */
export async function servePage(c: Context<AppEnv>): Promise<Response> {
  const url = new URL(c.req.url);
  const assets = c.env.ASSETS;
  if (!assets) return c.json({ error: { code: 'NOT_FOUND', message: 'Not found.', requestId: c.get('requestId') } }, 404);
  const head = c.req.method === 'HEAD';
  const match = matchPage(url.pathname);

  // One address per page: no trailing slash, lowercase for catalog pages.
  const tidy = match.route !== 'noindex' && match.known ? url.pathname.replace(/\/+$/, '').toLowerCase() || '/' : url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
  if (match.known && tidy !== url.pathname) return c.redirect(`${tidy}${url.search}`, 301);

  const db = getDb(c.env.DB);
  const cfg = await loadEffectiveConfig(db);
  const input: SeoRenderInput = { route: match.route, path: url.pathname, config: cfg, hasFilterQuery: url.search.length > 1 };

  if (match.known) {
    if (match.route === 'home' || match.route === 'shop') input.products = (await loadCatalog(db, false, getNow(c))).products;
    else if (match.route === 'category') {
      const cat = await loadCatalog(db, false, getNow(c));
      input.category = cat.categories.find((x) => x.slug === match.slug) ?? null;
      input.products = cat.products;
    } else if (match.route === 'product') {
      const found = await loadProductBySlug(db, match.slug!, false, getNow(c));
      if (found?.redirectedFrom) return c.redirect(`/p/${found.product.slug}${url.search}`, 301);
      input.product = found?.product ?? null;
      input.category = found?.category ?? null;
      input.skus = found?.skus ?? [];
    }
  }

  const out = renderSeo(input);
  const status = match.known ? out.status : 404;
  if (status === 404) { out.head.robots = 'noindex, nofollow'; out.head.links = []; }
  const shell = await assets.fetch(new Request(new URL('/', url), { headers: { accept: 'text/html' } }));
  const html = injectSeo(await shell.text(), out);
  const headers = new Headers(shell.headers); // keeps the security headers the host sets on the shell
  headers.set('content-type', 'text/html; charset=utf-8');
  headers.delete('content-length');
  headers.delete('etag');
  headers.set('cache-control', status === 200 && match.route !== 'noindex' ? 'public, max-age=60' : status === 200 ? 'no-cache' : 'no-store');
  if (out.head.robots.startsWith('noindex')) headers.set('x-robots-tag', out.head.robots);
  return new Response(head ? null : html, { status, headers });
}
