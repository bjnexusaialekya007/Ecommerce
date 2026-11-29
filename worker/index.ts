import { Hono } from 'hono';
import { AppError } from '../src/shared/errors';
import type { AppEnv, Env } from './env';
import { retryFailedEmails } from './services/notify';
import { expireDueOrders, loadOrder } from './services/orders';
import { envelope, STATUS_BY_CODE } from './lib/errors';
import { log } from './lib/logger';
import { bodyLimit, sameOrigin } from './middleware/security';
import { requestId } from './middleware/requestId';
import { catalogRoutes } from './routes/catalog';
import { configRoutes } from './routes/config';
import { makeDeps, type Deps } from './context';
import { loadSession } from './middleware/session';
import { authRoutes } from './routes/auth';
import { adminRoutes } from './routes/admin';
import { publicQuoteRoutes } from './routes/admin/people';
import { orderRoutes } from './routes/orders';
import { seoFileRoutes, servePage } from './routes/seo';

export function createApp(extend?: (api: Hono<AppEnv>) => void, deps: Partial<Deps> = {}) {
  const resolved = makeDeps(deps);
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => { c.set('deps', resolved); await next(); });
  app.use('*', requestId);

  const api = new Hono<AppEnv>();
  api.use('*', sameOrigin, bodyLimit(), loadSession);
  api.get('/health', (c) => c.json({ ok: true, env: c.env?.ENVIRONMENT ?? 'local', requestId: c.get('requestId') }));
  api.route('/', configRoutes);
  api.route('/', authRoutes);
  api.route('/', catalogRoutes);
  api.route('/', orderRoutes);
  api.route('/', publicQuoteRoutes);
  api.route('/admin', adminRoutes);
  extend?.(api);
  api.all('*', (c) => c.json(envelope('NOT_FOUND', 'Unknown API route.', c.get('requestId')), 404));
  app.route('/api', api);

  app.onError((err, c) => {
    const rid = c.get('requestId') ?? 'unknown';
    if (err instanceof AppError) {
      return c.json(envelope(err.code, err.message, rid, err.field), (STATUS_BY_CODE[err.code] ?? 400) as 400);
    }
    log('error', 'unhandled', { requestId: rid, path: new URL(c.req.url).pathname, error: err instanceof Error ? err.message : 'unknown' });
    return c.json(envelope('SERVER', 'Something went wrong on our side.', rid), 500);
  });

  // Everything else is the SPA (Workers Static Assets handles it in production).
  app.route('/', seoFileRoutes);
  app.all('*', async (c) => {
    if (!c.env?.ASSETS) return c.json(envelope('NOT_FOUND', 'Not found.', c.get('requestId')), 404);
    const isPage = (c.req.method === 'GET' || c.req.method === 'HEAD') && !/\.[a-z0-9]{1,8}$/i.test(new URL(c.req.url).pathname);
    return isPage ? servePage(c) : c.env.ASSETS.fetch(c.req.raw); // files (js, css, images, manifest) pass straight through
  });
  return app;
}

/** Cron (every 5 minutes): free stock held by unpaid orders, and resend mails that failed. Each step is safe to repeat. */
export async function runScheduled(env: Env, deps: Deps = makeDeps()): Promise<{ expired: number; resent: number }> {
  const expired = await expireDueOrders(env, deps.now());
  const resent = await retryFailedEmails(env, deps, (id) => loadOrder(env.DB, 'id = ?', id), { limit: 10 });
  return { expired, resent };
}

const app = createApp();
export default {
  fetch: app.fetch,
  scheduled: (_e: ScheduledController, env: Env, ctx: ExecutionContext) => { ctx.waitUntil(runScheduled(env)); },
} satisfies ExportedHandler<Env>;
