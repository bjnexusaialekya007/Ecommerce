import { and, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm';
import type { Category, Coupon, PriceTier, Product, Sku } from '../../src/shared/schemas';
import type { Db } from '../db';
import { categories, coupons, priceTiers, products, reservations, skus, slugHistory } from '../db/schema';

type ProductRow = typeof products.$inferSelect;
type SkuRow = typeof skus.$inferSelect;
type TierRow = typeof priceTiers.$inferSelect;
type CouponRow = typeof coupons.$inferSelect;

const parseList = <T>(json: string): T[] => {
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
};

export function toProduct(r: ProductRow, history: string[]): Product {
  return {
    id: r.id, categoryId: r.categoryId, slug: r.slug, slugHistory: history, name: r.name, description: r.description,
    ingredients: r.ingredients, allergens: r.allergens, veg: r.veg, hsnCode: r.hsnCode, gstRate: r.gstRate,
    shelfLifeDays: r.shelfLifeDays, storage: r.storage, bestseller: r.bestseller, imageUrl: r.imageUrl, altText: r.altText,
    ...(r.seoTitle ? { seoTitle: r.seoTitle } : {}), ...(r.seoDescription ? { seoDescription: r.seoDescription } : {}),
    faq: parseList(r.faqJson), synonyms: parseList(r.synonymsJson), searchKeywords: parseList(r.searchKeywordsJson),
    status: r.status, updatedAt: r.updatedAt,
  };
}

/**
 * wholesale=false returns a SKU WITHOUT any buyer-approved key (wholesalePricePaise, wholesaleMoq, tiers), so a public
 * response cannot leak them. The frontend reads wholesaleMoq only when the buyer is an approved wholesale buyer.
 */
export function toSku(r: SkuRow, wholesale: boolean): Sku {
  const base = {
    id: r.id, productId: r.productId, skuCode: r.skuCode, packLabel: r.packLabel, netWeightG: r.netWeightG, shipWeightG: r.shipWeightG,
    mrpPaise: r.mrpPaise, retailPricePaise: r.retailPricePaise, stockQty: r.stockQty, lowStockAt: r.lowStockAt, status: r.status,
  };
  if (!wholesale) return base as unknown as Sku;
  return { ...base, wholesalePricePaise: r.wholesalePricePaise, wholesaleMoq: r.wholesaleMoq };
}

export const toTier = (r: TierRow): PriceTier => ({ id: r.id, skuId: r.skuId, minQty: r.minQty, pricePaise: r.pricePaise });

export const toCoupon = (r: CouponRow): Coupon => ({
  code: r.code, type: r.type, value: r.value, maxDiscountPaise: r.maxDiscountPaise, minOrderPaise: r.minOrderPaise,
  validFromIso: r.validFrom, validToIso: r.validTo, maxUses: r.maxUses, usedCount: r.usedCount, active: r.active,
});

export interface LoadedCatalog {
  categories: Category[];
  products: Product[];
  skus: Sku[];
  tiers: PriceTier[];
}

/** Packs held by unpaid orders right now. Shoppers see (and quotes use) stock minus these holds. */
async function heldBySku(db: Db, now: Date): Promise<Map<string, number>> {
  const rows = await db
    .select({ skuId: reservations.skuId, qty: sql<number>`sum(${reservations.qty})` })
    .from(reservations)
    .where(and(isNull(reservations.releasedAt), gt(reservations.expiresAt, now.toISOString())))
    .groupBy(reservations.skuId);
  return new Map(rows.map((r) => [r.skuId, Number(r.qty)]));
}
const withAvailable = (rows: SkuRow[], held: Map<string, number>): SkuRow[] =>
  rows.map((r) => ({ ...r, stockQty: Math.max(0, r.stockQty - (held.get(r.id) ?? 0)) }));

async function historyByProduct(db: Db, ids: string[]): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (ids.length === 0) return map;
  for (const h of await db.select().from(slugHistory).where(inArray(slugHistory.productId, ids))) {
    map.set(h.productId, [...(map.get(h.productId) ?? []), h.slug]);
  }
  return map;
}

/** Storefront catalog: only active products and active SKUs. `wholesale` is true only for an approved wholesale session. */
export async function loadCatalog(db: Db, wholesale: boolean, now: Date = new Date()): Promise<LoadedCatalog> {
  const [cats, prodRows, rawSkuRows, held] = await Promise.all([
    db.select().from(categories).where(eq(categories.active, true)).orderBy(categories.sortOrder),
    db.select().from(products).where(eq(products.status, 'active')),
    db.select().from(skus).where(eq(skus.status, 'active')),
    heldBySku(db, now),
  ]);
  const skuRows = withAvailable(rawSkuRows, held);
  const prodIds = new Set(prodRows.map((p) => p.id));
  const activeSkus = skuRows.filter((s) => prodIds.has(s.productId));
  const history = await historyByProduct(db, [...prodIds]);
  const tierRows = wholesale && activeSkus.length ? await db.select().from(priceTiers) : [];
  const skuIds = new Set(activeSkus.map((s) => s.id));
  return {
    categories: cats.map((c) => ({ id: c.id, slug: c.slug, name: c.name, description: c.description, sortOrder: c.sortOrder, active: c.active })) as Category[],
    products: prodRows.map((p) => toProduct(p, history.get(p.id) ?? [])),
    skus: activeSkus.map((s) => toSku(s, wholesale)),
    tiers: tierRows.filter((t) => skuIds.has(t.skuId)).map(toTier),
  };
}

export async function loadProductBySlug(db: Db, slug: string, wholesale: boolean, now: Date = new Date()) {
  let row = (await db.select().from(products).where(and(eq(products.slug, slug), ne(products.status, 'archived'))).limit(1))[0];
  let redirectedFrom: string | undefined;
  if (!row) {
    const h = (await db.select().from(slugHistory).where(eq(slugHistory.slug, slug)).limit(1))[0];
    if (h) {
      row = (await db.select().from(products).where(and(eq(products.id, h.productId), ne(products.status, 'archived'))).limit(1))[0];
      if (row) redirectedFrom = slug;
    }
  }
  if (!row || row.status !== 'active') return null;
  const [cat, rawSkuRows, history, held] = await Promise.all([
    db.select().from(categories).where(eq(categories.id, row.categoryId)).limit(1),
    db.select().from(skus).where(and(eq(skus.productId, row.id), eq(skus.status, 'active'))),
    historyByProduct(db, [row.id]),
    heldBySku(db, now),
  ]);
  const skuRows = withAvailable(rawSkuRows, held);
  const tierRows = wholesale && skuRows.length ? await db.select().from(priceTiers).where(inArray(priceTiers.skuId, skuRows.map((s) => s.id))) : [];
  return {
    product: toProduct(row, history.get(row.id) ?? []),
    category: cat[0] ? ({ id: cat[0].id, slug: cat[0].slug, name: cat[0].name, description: cat[0].description, sortOrder: cat[0].sortOrder, active: cat[0].active } as Category) : null,
    skus: skuRows.map((s) => toSku(s, wholesale)),
    tiers: tierRows.map(toTier),
    redirectedFrom,
  };
}

export async function loadCoupons(db: Db): Promise<Coupon[]> {
  return (await db.select().from(coupons)).map(toCoupon);
}
