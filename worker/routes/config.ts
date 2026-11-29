import { Hono } from 'hono';
import type { ClientConfig } from '../../src/config/schema';
import type { AppEnv } from '../env';
import { getDb } from '../db';
import { loadEffectiveConfig } from '../services/config';

// Public subset only. Admin allowlist and anything operational never leaves the server.
export function toPublicConfig(cfg: ClientConfig): Omit<ClientConfig, 'adminAllowlist'> {
  const { adminAllowlist: _drop, ...rest } = cfg;
  void _drop;
  return rest;
}

export const configRoutes = new Hono<AppEnv>().get('/config/public', async (c) => {
  c.header('cache-control', 'public, max-age=60');
  return c.json(toPublicConfig(await loadEffectiveConfig(getDb(c.env.DB))));
});
