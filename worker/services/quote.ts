import type { z } from 'zod';
import { computeQuote, type QuoteResponse } from '../../src/shared/quote';
import type { QuoteRequestSchema } from '../../src/shared/schemas';
import { getDb } from '../db';
import { loadCatalog, loadCoupons } from './catalog';
import { loadEffectiveConfig } from './config';

type QuoteBody = z.infer<typeof QuoteRequestSchema>;

/** One place that prices a cart on the server: the quote endpoint and order creation both use it. */
export async function computeServerQuote(d1: D1Database, now: Date, approvedWholesale: boolean, body: QuoteBody): Promise<QuoteResponse> {
  const db = getDb(d1);
  const [cfg, catalog, couponList] = await Promise.all([loadEffectiveConfig(db), loadCatalog(db, approvedWholesale, now), loadCoupons(db)]);
  return computeQuote({
    lines: body.lines,
    buyerType: approvedWholesale ? 'wholesale' : 'retail',
    mode: body.mode,
    pincode: body.pincode,
    stateCode: body.stateCode,
    couponCode: body.couponCode,
    gstin: body.gstin,
    now,
    config: cfg,
    catalog: { products: catalog.products, skus: catalog.skus, tiers: catalog.tiers, coupons: couponList },
    sessionApprovedWholesale: approvedWholesale,
  });
}
