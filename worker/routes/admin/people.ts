import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { getNow } from '../../context';
import type { AppEnv } from '../../env';
import { fail } from '../../lib/errors';
import { parseBody } from '../../lib/validate';
import { randomToken } from '../../lib/crypto';
import { notifyBuyer } from '../../services/notify';
import { auditStmt } from '../../services/audit';
import { rowToCustomer } from '../../services/auth';
import { rateLimit } from '../../services/rateLimit';

const COLS = 'id, name, phone, email, buyer_type, business_name, gstin, state_code, address, wholesale_status, reject_reason, created_at';
const buyer = async (db: D1Database, id: string) => {
  const r = await db.prepare(`SELECT ${COLS} FROM customers WHERE id = ? AND buyer_type = 'wholesale' AND anonymised_at IS NULL`).bind(id).first<Record<string, string | null>>();
  if (!r) throw fail('NOT_FOUND', 'Buyer not found.');
  return r;
};

interface QuoteRow { id: string; name: string; phone: string; email: string; gstin: string; items_json: string; message: string; status: string; reply_note: string; created_at: string }
const toQuote = (r: QuoteRow) => ({ id: r.id, name: r.name, phone: r.phone, email: r.email, gstin: r.gstin, items: JSON.parse(r.items_json) as unknown[], message: r.message, status: r.status, replyNote: r.reply_note, createdAt: r.created_at });

export const adminPeopleRoutes = new Hono<AppEnv>()
  .get('/buyers', async (c) => {
    const rows = (await c.env.DB.prepare(`SELECT ${COLS} FROM customers WHERE buyer_type = 'wholesale' AND anonymised_at IS NULL ORDER BY created_at DESC LIMIT 500`).all<Record<string, string | null>>()).results;
    return c.json(rows.map(rowToCustomer));
  })
  .post('/buyers/:id/approve', async (c) => {
    const b = await buyer(c.env.DB, c.req.param('id'));
    if (!b.gstin) throw fail('VALIDATION', 'This buyer has no GSTIN on file.');
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE customers SET wholesale_status = 'approved', approved_at = ?, reject_reason = NULL WHERE id = ?").bind(getNow(c).toISOString(), b.id),
      auditStmt(c, 'wholesale:approve', b.business_name || b.email!, `Approved GSTIN ${b.gstin}`),
    ]);
    await notifyBuyer(c.env, c.get('deps'), { email: b.email ?? '', name: b.name ?? '' }, 'wholesale_approved');
    return c.json(rowToCustomer(await buyer(c.env.DB, b.id!)));
  })
  .post('/buyers/:id/reject', async (c) => {
    const { reason } = await parseBody(c, z.object({ reason: z.string().trim().min(3, 'Give a short reason').max(300) }));
    const b = await buyer(c.env.DB, c.req.param('id'));
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE customers SET wholesale_status = 'rejected', approved_at = NULL, reject_reason = ? WHERE id = ?").bind(reason, b.id),
      auditStmt(c, 'wholesale:reject', b.business_name || b.email!, reason),
    ]);
    await notifyBuyer(c.env, c.get('deps'), { email: b.email ?? '', name: b.name ?? '', reason }, 'wholesale_rejected');
    return c.json(rowToCustomer(await buyer(c.env.DB, b.id!)));
  })
  .get('/quotes', async (c) => {
    const rows = (await c.env.DB.prepare('SELECT * FROM quote_requests ORDER BY created_at DESC LIMIT 300').all<QuoteRow>()).results;
    return c.json(rows.map(toQuote));
  })
  .post('/quotes/:id', async (c) => {
    const b = await parseBody(c, z.object({ status: z.enum(['new', 'replied', 'closed']), replyNote: z.string().trim().max(1000).default('') }));
    const id = c.req.param('id');
    const res = await c.env.DB.batch([
      c.env.DB.prepare('UPDATE quote_requests SET status = ?, reply_note = ? WHERE id = ?').bind(b.status, b.replyNote, id),
      auditStmt(c, 'quote:update', id, `Status ${b.status}`),
    ]);
    if (res[0]!.meta.changes !== 1) throw fail('NOT_FOUND', 'Quote request not found.');
    return c.json(toQuote((await c.env.DB.prepare('SELECT * FROM quote_requests WHERE id = ?').bind(id).first<QuoteRow>())!));
  });

// Public: a business asks for a bulk quote. The server looks up names and codes itself.
const QuoteSubmit = z.object({
  name: z.string().trim().min(2).max(100),
  phone: z.string().trim().regex(/^[6-9]\d{9}$/, 'Enter a 10-digit mobile number'),
  email: z.string().trim().email().max(120).optional(),
  gstin: z.string().trim().toUpperCase().regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, 'Invalid GSTIN').optional().or(z.literal('')),
  items: z.array(z.object({ skuId: z.string().min(1).max(60), qty: z.number().int().min(1).max(100000) })).min(1).max(30),
  message: z.string().trim().max(1000).default(''),
});
const ipOf = (c: Context<AppEnv>): string => c.req.header('cf-connecting-ip') ?? 'unknown';

export const publicQuoteRoutes = new Hono<AppEnv>().post('/wholesale/quotes', async (c) => {
  const now = getNow(c);
  await rateLimit(c.env.DB, `quote:ip:${ipOf(c)}`, 5, 3600, now);
  const b = await parseBody(c, QuoteSubmit);
  const marks = b.items.map(() => '?').join(',');
  const found = (await c.env.DB
    .prepare(`SELECT s.id, s.sku_code, s.pack_label, p.name FROM skus s JOIN products p ON p.id = s.product_id WHERE s.id IN (${marks}) AND s.status = 'active' AND p.status = 'active'`)
    .bind(...b.items.map((i) => i.skuId)).all<{ id: string; sku_code: string; pack_label: string; name: string }>()).results;
  const by = new Map(found.map((f) => [f.id, f]));
  const items = b.items.map((i) => {
    const f = by.get(i.skuId);
    if (!f) throw fail('VALIDATION', 'One of the products is no longer available.', 'items');
    return { skuId: i.skuId, skuCode: f.sku_code, name: `${f.name} (${f.pack_label})`, qty: i.qty };
  });
  const id = `quote_${randomToken(9)}`;
  const email = b.email ?? c.get('session').buyer?.email ?? '';
  await c.env.DB.prepare('INSERT INTO quote_requests (id, name, phone, email, gstin, items_json, message, status, reply_note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, b.name, b.phone, email, b.gstin ?? '', JSON.stringify(items), b.message, 'new', '', now.toISOString()).run();
  return c.json({ id, name: b.name, phone: b.phone, email, gstin: b.gstin ?? '', items, message: b.message, status: 'new', replyNote: '', createdAt: now.toISOString() }, 201);
});
