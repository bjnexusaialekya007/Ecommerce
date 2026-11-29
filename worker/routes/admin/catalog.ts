import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { CsvImportRowSchema, ProductFaqSchema } from '../../../src/shared/schemas';
import { getNow } from '../../context';
import { getDb } from '../../db';
import { categories, priceTiers, products, skus, slugHistory } from '../../db/schema';
import type { AppEnv } from '../../env';
import { randomToken } from '../../lib/crypto';
import { fail } from '../../lib/errors';
import { insertStmt, updateStmt, type SqlRow } from '../../lib/sql';
import { parseBody } from '../../lib/validate';
import { actorOf, auditStmt } from '../../services/audit';
import { toProduct, toSku, toTier } from '../../services/catalog';

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const STATUS = z.enum(['draft', 'active', 'archived']);
const IMAGE = z.string().trim().max(500).refine((v) => v === '' || /^https:\/\//.test(v) || v.startsWith('/'), 'Image must be an https:// link or a /path').nullable();

const ProductInput = z.object({
  id: z.string().optional(),
  categoryId: z.string().optional(),
  slug: z.string().trim().regex(SLUG, 'Use lowercase letters, numbers and hyphens').max(80).optional(),
  name: z.string().trim().min(2).max(120).optional(),
  description: z.string().max(4000).optional(),
  ingredients: z.string().max(2000).optional(),
  allergens: z.string().max(500).optional(),
  veg: z.boolean().optional(),
  hsnCode: z.string().regex(/^\d{4,8}$/).optional(),
  gstRate: z.number().int().refine((n) => [0, 5, 12, 18, 28].includes(n), 'GST must be 0, 5, 12, 18 or 28').optional(),
  shelfLifeDays: z.number().int().min(1).max(3650).optional(),
  storage: z.string().max(500).optional(),
  bestseller: z.boolean().optional(),
  imageUrl: IMAGE.optional(),
  altText: z.string().max(200).optional(),
  seoTitle: z.string().max(120).optional(),
  seoDescription: z.string().max(300).optional(),
  faq: z.array(ProductFaqSchema).max(20).optional(),
  synonyms: z.array(z.string().max(60)).max(30).optional(),
  searchKeywords: z.array(z.string().max(60)).max(30).optional(),
  status: STATUS.optional(),
});

const TierInput = z.object({ minQty: z.number().int().min(1), pricePaise: z.number().int().positive() });
const SkuInput = z.object({
  id: z.string().optional(),
  productId: z.string().optional(),
  skuCode: z.string().trim().regex(/^[A-Z0-9-]+$/, 'Use capital letters, numbers and hyphens').max(40).optional(),
  packLabel: z.string().trim().min(1).max(40).optional(),
  netWeightG: z.number().int().positive().optional(),
  shipWeightG: z.number().int().positive().optional(),
  mrpPaise: z.number().int().positive().optional(),
  retailPricePaise: z.number().int().positive().optional(),
  wholesalePricePaise: z.number().int().positive().nullable().optional(),
  wholesaleMoq: z.number().int().min(1).optional(),
  stockQty: z.number().int().min(0).max(1_000_000).optional(),
  lowStockAt: z.number().int().min(0).optional(),
  status: STATUS.optional(),
  tiers: z.array(TierInput).max(10).optional(),
});

const json = (v: unknown): string => JSON.stringify(v);
const slugify = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);

async function assertSlugFree(db: D1Database, slug: string, productId: string | null): Promise<void> {
  const own = await db.prepare('SELECT id FROM products WHERE slug = ? AND id != ?').bind(slug, productId ?? '').first();
  const old = await db.prepare('SELECT product_id FROM slug_history WHERE slug = ? AND product_id != ?').bind(slug, productId ?? '').first();
  if (own || old) throw fail('VALIDATION', 'That web address (slug) is already used by another product.', 'slug');
}

export const adminCatalogRoutes = new Hono<AppEnv>()
  // Everything, including drafts, archived items and wholesale prices (owner only).
  .get('/catalog', async (c) => {
    const db = getDb(c.env.DB);
    const [cats, prods, skuRows, tiers, hist] = await Promise.all([db.select().from(categories), db.select().from(products), db.select().from(skus), db.select().from(priceTiers), db.select().from(slugHistory)]);
    const h = new Map<string, string[]>();
    for (const r of hist) h.set(r.productId, [...(h.get(r.productId) ?? []), r.slug]);
    return c.json({
      categories: cats.map((x) => ({ id: x.id, slug: x.slug, name: x.name, description: x.description, sortOrder: x.sortOrder, active: x.active })),
      products: prods.map((p) => toProduct(p, h.get(p.id) ?? [])),
      skus: skuRows.map((s) => toSku(s, true)),
      tiers: tiers.map(toTier),
    });
  })
  .post('/products', async (c) => {
    const b = await parseBody(c, ProductInput);
    const d1 = c.env.DB;
    const at = getNow(c).toISOString();
    const fields: SqlRow = {};
    const set = (col: string, v: string | number | boolean | null | undefined) => { if (v !== undefined) fields[col] = typeof v === 'boolean' ? (v ? 1 : 0) : v; };
    set('category_id', b.categoryId); set('name', b.name); set('description', b.description); set('ingredients', b.ingredients); set('allergens', b.allergens);
    set('veg', b.veg); set('hsn_code', b.hsnCode); set('gst_rate', b.gstRate); set('shelf_life_days', b.shelfLifeDays); set('storage', b.storage); set('bestseller', b.bestseller);
    set('image_url', b.imageUrl === '' ? null : b.imageUrl); set('alt_text', b.altText); set('seo_title', b.seoTitle); set('seo_description', b.seoDescription); set('status', b.status);
    if (b.faq) fields.faq_json = json(b.faq);
    if (b.synonyms) fields.synonyms_json = json(b.synonyms);
    if (b.searchKeywords) fields.search_keywords_json = json(b.searchKeywords);
    if (b.categoryId && !(await d1.prepare('SELECT 1 AS x FROM categories WHERE id = ?').bind(b.categoryId).first())) throw fail('VALIDATION', 'Unknown category.', 'categoryId');

    if (b.id) {
      const prev = await d1.prepare('SELECT slug, name FROM products WHERE id = ?').bind(b.id).first<{ slug: string; name: string }>();
      if (!prev) throw fail('NOT_FOUND', 'Product not found.');
      const stmts: D1PreparedStatement[] = [];
      if (b.slug && b.slug !== prev.slug) {
        await assertSlugFree(d1, b.slug, b.id);
        fields.slug = b.slug;
        stmts.push(
          d1.prepare('INSERT OR IGNORE INTO slug_history (slug, product_id, created_at) VALUES (?, ?, ?)').bind(prev.slug, b.id, at), // the old address keeps redirecting
          d1.prepare('DELETE FROM slug_history WHERE slug = ? AND product_id = ?').bind(b.slug, b.id),
        );
      }
      fields.updated_at = at;
      stmts.unshift(updateStmt(d1, 'products', b.id, fields));
      stmts.push(auditStmt(c, 'product:update', (b.slug ?? prev.slug), `Updated ${b.name ?? prev.name}`));
      await d1.batch(stmts);
    } else {
      for (const k of ['categoryId', 'name', 'hsnCode', 'gstRate', 'shelfLifeDays'] as const) if (b[k] === undefined) throw fail('VALIDATION', `${k} is required.`, k);
      const slug = b.slug ?? slugify(b.name!);
      if (!SLUG.test(slug)) throw fail('VALIDATION', 'Could not make a web address from the name; enter one.', 'slug');
      await assertSlugFree(d1, slug, null);
      const id = `prod_${randomToken(9)}`;
      await d1.batch([
        insertStmt(d1, 'products', { id, slug, status: 'draft', alt_text: b.name!, updated_at: at, ...fields }), // new products start as drafts
        auditStmt(c, 'product:create', slug, `Created ${b.name}`),
      ]);
      b.id = id;
    }
    const db = getDb(c.env.DB);
    const row = (await db.select().from(products).where(eq(products.id, b.id)))[0]!;
    const hist = (await db.select().from(slugHistory).where(eq(slugHistory.productId, b.id))).map((h) => h.slug);
    return c.json(toProduct(row, hist));
  })
  .post('/skus', async (c) => {
    const b = await parseBody(c, SkuInput);
    const d1 = c.env.DB;
    const at = getNow(c).toISOString();
    const actor = actorOf(c);
    let prev: { id: string; sku_code: string; product_id: string; mrp_paise: number; retail_price_paise: number; wholesale_price_paise: number | null } | null = null;
    if (b.id) {
      prev = await d1.prepare('SELECT id, sku_code, product_id, mrp_paise, retail_price_paise, wholesale_price_paise FROM skus WHERE id = ?').bind(b.id).first();
      if (!prev) throw fail('NOT_FOUND', 'SKU not found.');
    }
    const mrp = b.mrpPaise ?? prev?.mrp_paise;
    const retail = b.retailPricePaise ?? prev?.retail_price_paise;
    const wholesale = b.wholesalePricePaise === undefined ? prev?.wholesale_price_paise ?? null : b.wholesalePricePaise;
    if (mrp !== undefined && retail !== undefined && retail > mrp) throw fail('VALIDATION', 'Selling price cannot be above MRP.', 'retailPricePaise');
    if (wholesale !== null && retail !== undefined && wholesale > retail) throw fail('VALIDATION', 'Wholesale price cannot be above the retail price.', 'wholesalePricePaise');
    if (b.tiers) {
      const q = b.tiers.map((t) => t.minQty);
      if (new Set(q).size !== q.length) throw fail('VALIDATION', 'Two price tiers have the same minimum quantity.', 'tiers');
    }
    const fields: SqlRow = {};
    const set = (col: string, v: string | number | null | undefined) => { if (v !== undefined) fields[col] = v; };
    set('pack_label', b.packLabel); set('net_weight_g', b.netWeightG); set('ship_weight_g', b.shipWeightG); set('mrp_paise', b.mrpPaise); set('retail_price_paise', b.retailPricePaise);
    set('wholesale_price_paise', b.wholesalePricePaise); set('wholesale_moq', b.wholesaleMoq); set('stock_qty', b.stockQty); set('low_stock_at', b.lowStockAt); set('status', b.status);
    const stmts: D1PreparedStatement[] = [];
    let id: string;
    let code: string;
    if (prev) {
      id = prev.id; code = prev.sku_code;
      if (b.skuCode && b.skuCode !== prev.sku_code) {
        if (await d1.prepare('SELECT 1 AS x FROM order_items WHERE sku_id = ? LIMIT 1').bind(prev.id).first()) throw fail('FORBIDDEN', `SKU code ${prev.sku_code} is used in orders and cannot be renamed. Archive it and create a new SKU.`, 'skuCode');
        fields.sku_code = b.skuCode; code = b.skuCode;
      }
      if (b.productId && b.productId !== prev.product_id) throw fail('VALIDATION', 'A SKU cannot be moved to another product.', 'productId');
      if (Object.keys(fields).length) stmts.push(updateStmt(d1, 'skus', id, fields));
      if (b.retailPricePaise !== undefined && b.retailPricePaise !== prev.retail_price_paise) {
        stmts.push(insertStmt(d1, 'price_log', { id: `pl_${randomToken(9)}`, sku_id: id, sku_code: code, old_retail_paise: prev.retail_price_paise, new_retail_paise: b.retailPricePaise, changed_by: actor, changed_at: at }));
      }
      stmts.push(auditStmt(c, 'sku:update', code, `Stock ${b.stockQty ?? 'unchanged'}, retail ${retail !== undefined ? `₹${(retail / 100).toFixed(2)}` : 'unchanged'}`));
    } else {
      for (const k of ['productId', 'skuCode', 'packLabel', 'netWeightG', 'shipWeightG', 'mrpPaise', 'retailPricePaise'] as const) if (b[k] === undefined) throw fail('VALIDATION', `${k} is required.`, k);
      if (!(await d1.prepare('SELECT 1 AS x FROM products WHERE id = ?').bind(b.productId).first())) throw fail('VALIDATION', 'Unknown product.', 'productId');
      if (await d1.prepare('SELECT 1 AS x FROM skus WHERE sku_code = ?').bind(b.skuCode).first()) throw fail('VALIDATION', 'That SKU code already exists.', 'skuCode');
      id = `sku_${randomToken(9)}`; code = b.skuCode!;
      stmts.push(insertStmt(d1, 'skus', { id, product_id: b.productId!, sku_code: code, status: 'draft', ...fields }), auditStmt(c, 'sku:create', code, `Created ${b.packLabel}`));
    }
    if (b.tiers) {
      stmts.push(d1.prepare('DELETE FROM price_tiers WHERE sku_id = ?').bind(id));
      for (const t of b.tiers) stmts.push(insertStmt(d1, 'price_tiers', { id: `tier_${randomToken(9)}`, sku_id: id, min_qty: t.minQty, price_paise: t.pricePaise }));
    }
    await d1.batch(stmts);
    const db = getDb(c.env.DB);
    const row = (await db.select().from(skus).where(eq(skus.id, id)))[0]!;
    const tiers = (await db.select().from(priceTiers).where(eq(priceTiers.skuId, id))).map(toTier);
    return c.json({ ...toSku(row, true), tiers });
  })
  .post('/csv/dry-run', async (c) => c.json(csvCheck((await parseBody(c, CsvBody)).rows)))
  .post('/csv/commit', async (c) => {
    const { rows } = await parseBody(c, CsvBody);
    const check = csvCheck(rows);
    if (!check.ok) throw fail('VALIDATION', 'The file has errors; nothing was imported. Run the check and fix the listed rows.');
    const d1 = c.env.DB;
    const at = getNow(c).toISOString();
    const actor = actorOf(c);
    const parsed = rows.map((r) => CsvImportRowSchema.parse(r));
    const stmts: D1PreparedStatement[] = [];
    const cats = new Set<string>();
    const prods = new Set<string>();
    for (const r of parsed) {
      if (!cats.has(r.category_slug)) {
        cats.add(r.category_slug);
        stmts.push(d1.prepare("INSERT OR IGNORE INTO categories (id, slug, name, description, sort_order, active) VALUES (?, ?, ?, 'Imported category', (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM categories), 1)").bind(`cat_${r.category_slug}`, r.category_slug, r.category_slug.replace(/-/g, ' ')));
      }
      if (!prods.has(r.product_slug)) {
        prods.add(r.product_slug);
        stmts.push(d1.prepare('INSERT INTO products (id, category_id, slug, name, description, ingredients, veg, hsn_code, gst_rate, shelf_life_days, alt_text, status, updated_at) SELECT ?, (SELECT id FROM categories WHERE slug = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM products WHERE slug = ?)')
          .bind(`prod_${r.product_slug}`, r.category_slug, r.product_slug, r.product_name, r.product_name, r.ingredients, r.veg === '1' || r.veg === 'true' ? 1 : 0, r.hsn_code, r.gst_rate, r.shelf_life_days, r.product_name, r.status, at, r.product_slug));
      }
      const retail = Math.round(r.retail_rupees * 100);
      stmts.push(d1.prepare('INSERT INTO price_log (id, sku_id, sku_code, old_retail_paise, new_retail_paise, changed_by, changed_at) SELECT ?, id, sku_code, retail_price_paise, ?, ?, ? FROM skus WHERE sku_code = ? AND retail_price_paise != ?').bind(`pl_${randomToken(9)}`, retail, actor, at, r.sku_code, retail));
      stmts.push(d1.prepare(`INSERT INTO skus (id, product_id, sku_code, pack_label, net_weight_g, ship_weight_g, mrp_paise, retail_price_paise, wholesale_price_paise, wholesale_moq, stock_qty, status)
        VALUES (?, (SELECT id FROM products WHERE slug = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (sku_code) DO UPDATE SET pack_label = excluded.pack_label, net_weight_g = excluded.net_weight_g, ship_weight_g = excluded.ship_weight_g, mrp_paise = excluded.mrp_paise, retail_price_paise = excluded.retail_price_paise, wholesale_price_paise = excluded.wholesale_price_paise, wholesale_moq = excluded.wholesale_moq, stock_qty = excluded.stock_qty, status = excluded.status`)
        .bind(`sku_${randomToken(9)}`, r.product_slug, r.sku_code, r.pack_label, r.net_weight_g, r.ship_weight_g, Math.round(r.mrp_rupees * 100), retail, r.wholesale_rupees ? Math.round(r.wholesale_rupees * 100) : null, r.wholesale_moq, r.stock_qty, r.status));
    }
    stmts.push(auditStmt(c, 'csv:import', 'catalog', `Imported ${parsed.length} rows`));
    await d1.batch(stmts); // one batch: all rows or none
    return c.json({ imported: parsed.length });
  });

const CsvBody = z.object({ rows: z.array(z.record(z.string(), z.unknown())).min(1).max(200) });
function csvCheck(rows: Array<Record<string, unknown>>) {
  const errors: Array<{ row: number; error: string }> = [];
  const seen = new Set<string>();
  rows.forEach((r, i) => {
    const p = CsvImportRowSchema.safeParse(r);
    if (!p.success) { errors.push({ row: i + 1, error: p.error.issues.map((x) => `${x.path.join('.')}: ${x.message}`).join('; ') }); return; }
    if (p.data.retail_rupees > p.data.mrp_rupees) errors.push({ row: i + 1, error: 'retail_rupees: cannot be above mrp_rupees' });
    else if (seen.has(p.data.sku_code)) errors.push({ row: i + 1, error: `Duplicate sku_code in file: ${p.data.sku_code}` });
    seen.add(p.data.sku_code);
  });
  return { ok: errors.length === 0, errors, validCount: rows.length - errors.length };
}
