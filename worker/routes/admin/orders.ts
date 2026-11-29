import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../../env';
import { fail } from '../../lib/errors';
import { parseBody } from '../../lib/validate';
import { resolveMismatch, shipOrder, transitionOrder } from '../../services/adminOrders';
import { retryFailedEmails } from '../../services/notify';
import { loadOrder, loadOrders } from '../../services/orders';

const STATUSES = ['pending_payment', 'paid', 'packed', 'shipped', 'delivered', 'cancelled', 'expired', 'refunded'] as const;

export const adminOrderRoutes = new Hono<AppEnv>()
  .get('/orders', async (c) => {
    const status = c.req.query('status');
    if (status && status !== 'all' && !(STATUSES as readonly string[]).includes(status)) throw fail('VALIDATION', 'Unknown status.', 'status');
    const orders = status && status !== 'all' ? await loadOrders(c.env.DB, 'status = ?', [status], 300) : await loadOrders(c.env.DB, '1 = 1', [], 300);
    return c.json(orders);
  })
  .get('/orders/:id', async (c) => {
    const o = await loadOrder(c.env.DB, 'id = ?', c.req.param('id'));
    if (!o) throw fail('NOT_FOUND', 'Order not found.');
    return c.json(o);
  })
  .post('/orders/:id/transition', async (c) => {
    const b = await parseBody(c, z.object({ status: z.enum(STATUSES), reason: z.string().trim().max(200).optional() }));
    return c.json(await transitionOrder(c, c.req.param('id'), b.status, b.reason));
  })
  .post('/orders/:id/ship', async (c) => {
    const b = await parseBody(c, z.object({ courierName: z.string().trim().max(60), trackingId: z.string().trim().max(60), trackingUrl: z.string().trim().max(300).optional(), weightG: z.number().int().positive().max(100000).optional() }));
    return c.json(await shipOrder(c, c.req.param('id'), b));
  })
  .post('/orders/:id/retry-email', async (c) => {
    const id = c.req.param('id');
    if (!(await loadOrder(c.env.DB, 'id = ?', id))) throw fail('NOT_FOUND', 'Order not found.');
    const sent = await retryFailedEmails(c.env, c.get('deps'), (oid) => loadOrder(c.env.DB, 'id = ?', oid), { orderId: id });
    if (sent === 0) throw fail('VALIDATION', 'There is no failed email to resend for this order, or it failed again. Check the mail log.');
    return c.json((await loadOrder(c.env.DB, 'id = ?', id))!);
  })
  .post('/orders/:id/resolve-mismatch', async (c) => c.json(await resolveMismatch(c, c.req.param('id'))));
