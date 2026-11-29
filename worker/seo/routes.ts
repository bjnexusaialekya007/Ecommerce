import type { SeoRouteKey } from '../../src/seo/render';

export interface PageMatch {
  /** Which SEO template applies. */
  route: SeoRouteKey;
  slug?: string;
  /** false = the path is not a page of this store (answered with 404, never a soft 200). */
  known: boolean;
}

const STATIC: Record<string, SeoRouteKey> = {
  '/': 'home', '/shop': 'shop', '/about': 'about', '/contact': 'contact', '/faq': 'faq', '/wholesale': 'wholesale',
  '/policies/privacy': 'privacy', '/policies/terms': 'terms', '/policies/refund': 'refund', '/policies/shipping': 'shipping',
};
// Real pages that must stay out of search results (private, transactional, or developer-only).
const NOINDEX_EXACT = new Set(['/cart', '/checkout', '/track', '/busy', '/maintenance', '/offline', '/account', '/admin', '/policies', '/wholesale/register', '/wholesale/login', '/wholesale/quote']);
const NOINDEX_PREFIX = ['/admin/', '/dev/', '/order/', '/invoice/'];
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function matchPage(pathname: string): PageMatch {
  const p = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  const lower = p.toLowerCase();
  if (STATIC[lower]) return { route: STATIC[lower]!, known: true };
  const prod = /^\/p\/([^/]+)$/.exec(lower);
  if (prod && SLUG.test(prod[1]!)) return { route: 'product', slug: prod[1]!, known: true };
  const cat = /^\/c\/([^/]+)$/.exec(lower);
  if (cat && SLUG.test(cat[1]!)) return { route: 'category', slug: cat[1]!, known: true };
  if (NOINDEX_EXACT.has(lower) || NOINDEX_PREFIX.some((x) => p.startsWith(x) && p.length > x.length)) return { route: 'noindex', known: true };
  return { route: 'noindex', known: false };
}
