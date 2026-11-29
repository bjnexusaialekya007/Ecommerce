import type { ClientConfig } from '../../src/config/schema';
import { clientConfig } from '../../src/config/client.config';
import type { Db } from '../db';
import { settings, shippingRates, zones } from '../db/schema';

/**
 * Effective config for pricing and shop status: the customer's static config, with zones, shipping slabs
 * and the shop switch taken from D1 so the owner's admin edits (W6) take effect without a redeploy.
 * Tables empty -> fall back to the static config.
 */
export async function loadEffectiveConfig(db: Db): Promise<ClientConfig> {
  const [zoneRows, rateRows, settingRows] = await Promise.all([db.select().from(zones), db.select().from(shippingRates), db.select().from(settings)]);
  const cfg: ClientConfig = structuredClone(clientConfig);
  if (zoneRows.length) {
    cfg.zones = zoneRows.map((z) => ({
      id: z.id, name: z.name, pincodes: JSON.parse(z.pincodesJson) as string[], feePaise: z.feePaise, minOrderPaise: z.minOrderPaise, freeAbovePaise: z.freeAbovePaise,
    })) as ClientConfig['zones'];
  }
  if (rateRows.length) {
    cfg.shippingRates = rateRows.map((r) => ({
      id: r.id, zoneCode: r.zoneCode, zoneLabel: r.zoneLabel, minWeightG: r.minWeightG, maxWeightG: r.maxWeightG, feePaise: r.feePaise, freeAbovePaise: r.freeAbovePaise,
    }));
  }
  const get = (k: string) => settingRows.find((s) => s.key === k)?.value;
  // shop_switch: 'config' (or unset) = static config as is; 'auto' = follow opening hours; 'open' | 'busy' | 'closed' = manual override
  const sw = get('shop_switch');
  if (sw === 'auto') cfg.shopStatusMode = 'auto';
  else if (sw === 'open' || sw === 'busy' || sw === 'closed') {
    cfg.shopStatusMode = 'manual';
    cfg.manualShopStatus = sw;
    const note = get('shop_note');
    if (note !== undefined) cfg.manualStatusNote = note;
    cfg.manualBusyMinutes = Number(get('shop_busy_minutes') ?? 0) || 0;
  }
  // Owner-editable settings (whitelist). Anything else stays in the customer's config file.
  const maint = get('maintenance');
  if (maint === '1' || maint === '0') cfg.maintenance = maint === '1';
  const dd = Number(get('dispatch_days'));
  if (Number.isInteger(dd) && dd >= 1 && dd <= 15) cfg.dispatchDays = dd;
  const wa = get('whatsapp_number');
  if (wa) cfg.whatsapp = { ...cfg.whatsapp, number: wa };
  return cfg;
}
