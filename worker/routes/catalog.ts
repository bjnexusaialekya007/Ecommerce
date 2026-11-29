import { Hono } from 'hono';
import { z } from 'zod';
import { computeQuote } from '../../src/shared/quote';
import { computeDispatchDateIst, getShopStatus } from '../../src/shared/calendar';
import { CartLineSchema, FulfilmentModeSchema } from '../../src/shared/schemas';
import { getBuyer, getNow } from '../context';
import { getDb } from '../db';
import type { AppEnv } from '../env';
import { fail } from '../lib/errors';
import { parseBody } from '../lib/validate';
import { loadCatalog, loadCoupons, loadProductBySlug } from '../services/catalog';
import { loadEffectiveConfig } from '../services/config';

const QuoteRequestSchema = z.object({
  lines: z.array(CartLineSchema).min(1).max(50),
  mode: FulfilmentModeSchema,
  pincode: z.string().regex(/^\d{6}$/, 'Enter a 6-digit pincode.').optional(),
  stateCode: z.string().regex(/^\d{2}$/).optional(),
  couponCode: z.string().trim().max(40).optional(),
  gstin: z.string().trim().max(15).optional(),
});

export const catalogRoutes = new Hono<AppEnv>()
  .get('/shop-status', async (c) => {
    const cfg = await loadEffectiveConfig(getDb(c.env.DB));
    c.header('cache-control', 'no-store');
    return c.json(getShopStatus(cfg, getNow(c)));
  })
  .get('/catalog', async (c) => {
    const data = await loadCatalog(getDb(c.env.DB), getBuyer(c).approvedWholesale);
    // Coupon codes are never public. The server validates a code at quote time; admins read coupons through /admin (W6).
    c.header('cache-control', getBuyer(c).approvedWholesale ? 'private, no-store' : 'public, max-age=60');
    c.header('vary', 'cookie');
    return c.json({ ...data, coupons: [] });
  })
  .get('/products/:slug', async (c) => {
    const data = await loadProductBySlug(getDb(c.env.DB), c.req.param('slug'), getBuyer(c).approvedWholesale);
    if (!data) throw fail('NOT_FOUND', 'Product not found');
    c.header('cache-control', getBuyer(c).approvedWholesale ? 'private, no-store' : 'public, max-age=60');
    c.header('vary', 'cookie');
    return c.json(data);
  })
  .get('/serviceability', async (c) => {
    const pincode = c.req.query('pincode') ?? '';
    if (!/^\d{6}$/.test(pincode)) throw fail('VALIDATION', 'Enter a 6-digit pincode.', 'pincode');
    const cfg = await loadEffectiveConfig(getDb(c.env.DB));
    const zone = cfg.zones.find((z) => z.pincodes.includes(pincode));
    const courierOk = cfg.features.courier && cfg.fulfilment.courier;
    const dispatchBy = computeDispatchDateIst(getNow(c), cfg);
    if (zone && cfg.features.local && cfg.fulfilment.localDelivery) {
      return c.json({ pincode, serviceable: true, mode: 'local', zone: { name: zone.name, feePaise: zone.feePaise, minOrderPaise: zone.minOrderPaise, freeAbovePaise: zone.freeAbovePaise }, dispatchBy });
    }
    // Indian pincodes never start with 0
    if (!pincode.startsWith('0') && courierOk) return c.json({ pincode, serviceable: true, mode: 'courier', dispatchBy });
    return c.json({ pincode, serviceable: false, mode: null, pickupAvailable: cfg.features.pickup && cfg.fulfilment.pickup });
  })
  .post('/cart/quote', async (c) => {
    const body = await parseBody(c, QuoteRequestSchema);
    const db = getDb(c.env.DB);
    const buyer = getBuyer(c);
    const [cfg, catalog, couponList] = await Promise.all([loadEffectiveConfig(db), loadCatalog(db, buyer.approvedWholesale), loadCoupons(db)]);
    // The server loads every price, tax rate and stock number itself; the request carries only sku ids and quantities.
    const quote = computeQuote({
      lines: body.lines,
      buyerType: buyer.approvedWholesale ? 'wholesale' : 'retail',
      mode: body.mode,
      pincode: body.pincode,
      stateCode: body.stateCode,
      couponCode: body.couponCode,
      gstin: body.gstin,
      now: getNow(c),
      config: cfg,
      catalog: { products: catalog.products, skus: catalog.skus, tiers: catalog.tiers, coupons: couponList },
      sessionApprovedWholesale: buyer.approvedWholesale,
    });
    c.header('cache-control', 'no-store');
    return c.json(quote);
  });
