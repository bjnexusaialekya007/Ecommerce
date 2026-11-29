import { Hono } from 'hono';
import { z } from 'zod';
import { ShippingRateSlabSchema, ZoneSchema } from '../../../src/config/schema';
import { getNow } from '../../context';
import { getDb } from '../../db';
import type { AppEnv } from '../../env';
import { fail } from '../../lib/errors';
import { insertStmt } from '../../lib/sql';
import { parseBody } from '../../lib/validate';
import { auditStmt } from '../../services/audit';
import { loadCoupons } from '../../services/catalog';
import { loadEffectiveConfig } from '../../services/config';

const effective = (db: D1Database) => loadEffectiveConfig(getDb(db));
const put = (db: D1Database, key: string, value: string, at: string) =>
  db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').bind(key, value, at);

const CouponInput = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{3,20}$/, 'Code: 3-20 capital letters, numbers or hyphens'),
  type: z.enum(['percent', 'fixed']),
  value: z.number().int().positive(),
  maxDiscountPaise: z.number().int().positive().nullable(),
  minOrderPaise: z.number().int().nonnegative(),
  validFromIso: z.string().datetime({ offset: true }),
  validToIso: z.string().datetime({ offset: true }),
  maxUses: z.number().int().positive().nullable(),
  active: z.boolean(),
}); // usedCount is deliberately not accepted: only real orders change it

export const adminSettingsRoutes = new Hono<AppEnv>()
  .get('/config', async (c) => c.json(await effective(c.env.DB)))
  .get('/coupons', async (c) => c.json(await loadCoupons(getDb(c.env.DB))))
  .post('/coupons', async (c) => {
    const b = await parseBody(c, CouponInput);
    if (b.type === 'percent' && b.value > 100) throw fail('VALIDATION', 'A percentage cannot be above 100.', 'value');
    if (new Date(b.validToIso) <= new Date(b.validFromIso)) throw fail('VALIDATION', 'The end date must be after the start date.', 'validToIso');
    await c.env.DB.batch([
      c.env.DB.prepare(`INSERT INTO coupons (code, type, value, max_discount_paise, min_order_paise, valid_from, valid_to, max_uses, used_count, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        ON CONFLICT (code) DO UPDATE SET type = excluded.type, value = excluded.value, max_discount_paise = excluded.max_discount_paise, min_order_paise = excluded.min_order_paise, valid_from = excluded.valid_from, valid_to = excluded.valid_to, max_uses = excluded.max_uses, active = excluded.active`)
        .bind(b.code, b.type, b.value, b.maxDiscountPaise, b.minOrderPaise, b.validFromIso, b.validToIso, b.maxUses, b.active ? 1 : 0),
      auditStmt(c, 'coupon:upsert', b.code, `${b.type} ${b.value}`),
    ]);
    return c.json(await loadCoupons(getDb(c.env.DB)));
  })
  .post('/shipping-rates', async (c) => {
    const { rates } = await parseBody(c, z.object({ rates: z.array(ShippingRateSlabSchema).max(100) }));
    const ids = new Set<string>();
    const byZone = new Map<string, Array<[number, number]>>();
    for (const r of rates) {
      if (ids.has(r.id)) throw fail('VALIDATION', `Duplicate slab id ${r.id}.`, 'rates');
      ids.add(r.id);
      if (r.maxWeightG < r.minWeightG) throw fail('VALIDATION', `${r.zoneLabel}: maximum weight is below the minimum.`, 'rates');
      for (const [lo, hi] of byZone.get(r.zoneCode) ?? []) if (r.minWeightG <= hi && r.maxWeightG >= lo) throw fail('VALIDATION', `${r.zoneLabel}: weight slabs overlap.`, 'rates');
      byZone.set(r.zoneCode, [...(byZone.get(r.zoneCode) ?? []), [r.minWeightG, r.maxWeightG]]);
    }
    const db = c.env.DB;
    await db.batch([
      db.prepare('DELETE FROM shipping_rates'),
      ...rates.map((r) => insertStmt(db, 'shipping_rates', { id: r.id, zone_code: r.zoneCode, zone_label: r.zoneLabel, min_weight_g: r.minWeightG, max_weight_g: r.maxWeightG, fee_paise: r.feePaise, free_above_paise: r.freeAbovePaise })),
      auditStmt(c, 'shipping:update', 'slabs', `Updated ${rates.length} slabs`),
    ]);
    return c.json(await effective(db));
  })
  .post('/zones', async (c) => {
    const { zones } = await parseBody(c, z.object({ zones: z.array(ZoneSchema).max(50) }));
    const seenId = new Set<string>();
    const seenPin = new Map<string, string>();
    for (const z of zones) {
      if (seenId.has(z.id)) throw fail('VALIDATION', `Duplicate zone id ${z.id}.`, 'zones');
      seenId.add(z.id);
      for (const p of z.pincodes) {
        if (seenPin.has(p)) throw fail('VALIDATION', `Pincode ${p} is in both "${seenPin.get(p)}" and "${z.name}". A pincode can be in one zone only.`, 'zones');
        seenPin.set(p, z.name);
      }
    }
    const db = c.env.DB;
    await db.batch([
      db.prepare('DELETE FROM zone_pincodes'),
      db.prepare('DELETE FROM zones'),
      ...zones.map((z) => insertStmt(db, 'zones', { id: z.id, name: z.name, pincodes_json: JSON.stringify(z.pincodes), fee_paise: z.feePaise, min_order_paise: z.minOrderPaise, free_above_paise: z.freeAbovePaise })),
      ...zones.flatMap((z) => z.pincodes.map((p) => insertStmt(db, 'zone_pincodes', { pincode: p, zone_id: z.id }))),
      auditStmt(c, 'zones:update', 'pincodes', `Updated ${zones.length} local zones`),
    ]);
    return c.json(await effective(db));
  })
  .post('/settings', async (c) => {
    // Only these three are owner-editable; any other field in the request is ignored.
    const b = await parseBody(c, z.object({ maintenance: z.boolean().optional(), dispatchDays: z.number().int().min(1).max(15).optional(), whatsapp: z.object({ number: z.string().trim().min(8).max(20) }).optional() }));
    const at = getNow(c).toISOString();
    const db = c.env.DB;
    const stmts: D1PreparedStatement[] = [];
    if (b.maintenance !== undefined) stmts.push(put(db, 'maintenance', b.maintenance ? '1' : '0', at));
    if (b.dispatchDays !== undefined) stmts.push(put(db, 'dispatch_days', String(b.dispatchDays), at));
    if (b.whatsapp) stmts.push(put(db, 'whatsapp_number', b.whatsapp.number, at));
    stmts.push(auditStmt(c, 'settings:update', 'config', 'Updated store settings'));
    await db.batch(stmts);
    return c.json(await effective(db));
  })
  .post('/shop-switch', async (c) => {
    const b = await parseBody(c, z.object({ status: z.enum(['open', 'busy', 'closed', 'auto']), busyMinutes: z.number().int().min(0).max(240).optional(), note: z.string().trim().max(200).optional() }));
    const at = getNow(c).toISOString();
    const db = c.env.DB;
    await db.batch([
      put(db, 'shop_switch', b.status, at),
      put(db, 'shop_busy_minutes', String(b.busyMinutes ?? 0), at),
      put(db, 'shop_note', b.note ?? '', at),
      auditStmt(c, 'shop:switch', 'status', `Set ${b.status} (${b.note || 'no note'})`),
    ]);
    return c.json(await effective(db));
  })
  .get('/reports', async (c) => {
    const db = c.env.DB;
    const now = getNow(c);
    const today = new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10); // today's date in IST
    const live = "status IN ('paid','packed','shipped','delivered')";
    const sum = (since: string) => db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(total), 0) t FROM orders WHERE ${live} AND created_at >= ?`).bind(since).first<{ n: number; t: number }>();
    const [td, d7, d30, top] = await Promise.all([
      db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(total), 0) t FROM orders WHERE ${live} AND date(created_at, '+330 minutes') = ?`).bind(today).first<{ n: number; t: number }>(),
      sum(new Date(now.getTime() - 7 * 86_400_000).toISOString()),
      sum(new Date(now.getTime() - 30 * 86_400_000).toISOString()),
      db.prepare(`SELECT i.sku_code skuCode, i.name name, SUM(i.qty) qty, SUM(i.line_total) revenuePaise FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.${live} AND o.created_at >= ? GROUP BY i.sku_code, i.name ORDER BY revenuePaise DESC LIMIT 6`)
        .bind(new Date(now.getTime() - 30 * 86_400_000).toISOString()).all<{ skuCode: string; name: string; qty: number; revenuePaise: number }>(),
    ]);
    return c.json({ todayOrders: td!.n, todayRevenuePaise: td!.t, sevenDayRevenuePaise: d7!.t, thirtyDayRevenuePaise: d30!.t, topSkus: top.results });
  })
  .get('/audit', async (c) => {
    const db = c.env.DB;
    const [a, p] = await Promise.all([
      db.prepare('SELECT id, actor, action, entity, summary, created_at FROM audit_log ORDER BY created_at DESC, rowid DESC LIMIT 200').all<Record<string, string>>(),
      db.prepare('SELECT id, sku_id, sku_code, old_retail_paise, new_retail_paise, changed_by, changed_at FROM price_log ORDER BY changed_at DESC, rowid DESC LIMIT 200').all<Record<string, string | number>>(),
    ]);
    return c.json({
      audit: a.results.map((r) => ({ id: r.id, actor: r.actor, action: r.action, entity: r.entity, summary: r.summary, createdAt: r.created_at })),
      priceLog: p.results.map((r) => ({ id: r.id, skuId: r.sku_id, skuCode: r.sku_code, oldRetailPaise: r.old_retail_paise, newRetailPaise: r.new_retail_paise, changedBy: r.changed_by, changedAt: r.changed_at })),
    });
  })
  .get('/export', async (c) => {
    const db = c.env.DB;
    const tables = ['categories', 'products', 'slug_history', 'skus', 'price_tiers', 'customers', 'coupons', 'zones', 'zone_pincodes', 'shipping_rates', 'orders', 'order_items', 'payments', 'quote_requests', 'email_log', 'audit_log', 'price_log', 'settings', 'invoice_counters'];
    const snapshot: Record<string, unknown> = { exportedAt: getNow(c).toISOString() };
    for (const t of tables) snapshot[t] = (await db.prepare(`SELECT * FROM ${t}`).all()).results; // sessions, otp and rate limits are left out on purpose
    await db.batch([auditStmt(c, 'backup:export', 'all', 'Exported full JSON snapshot')]);
    c.header('cache-control', 'no-store');
    c.header('content-disposition', `attachment; filename="store-backup-${getNow(c).toISOString().slice(0, 10)}.json"`);
    return c.body(JSON.stringify(snapshot, null, 2), 200, { 'content-type': 'application/json' });
  });
