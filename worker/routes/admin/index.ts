import { Hono } from 'hono';
import type { AppEnv } from '../../env';
import { requireOwner } from '../../middleware/session';
import { adminCatalogRoutes } from './catalog';
import { adminOrderRoutes } from './orders';
import { adminPeopleRoutes } from './people';
import { adminSettingsRoutes } from './settings';

/** Everything under /api/admin needs an owner session; responses are never cached. */
export const adminRoutes = new Hono<AppEnv>();
adminRoutes.use('*', requireOwner, async (c, next) => { await next(); if (!c.res.headers.has('cache-control')) c.header('cache-control', 'no-store'); });
adminRoutes.route('/', adminOrderRoutes);
adminRoutes.route('/', adminCatalogRoutes);
adminRoutes.route('/', adminPeopleRoutes);
adminRoutes.route('/', adminSettingsRoutes);
