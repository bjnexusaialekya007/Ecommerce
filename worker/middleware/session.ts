import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../env';
import { fail } from '../lib/errors';
import { getSession, type CustomerRow } from '../context';
import { lookupSession, rowToCustomer, type DbRole } from '../services/auth';

export const COOKIE: Record<DbRole, string> = { owner: 'sid_owner', buyer: 'sid_buyer' };

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

export function setSessionCookie(env: { ENVIRONMENT: string }, role: DbRole, value: string, maxAgeSec: number): string {
  const secure = env.ENVIRONMENT === 'local' ? '' : '; Secure';
  return `${COOKIE[role]}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`;
}

/** Resolves owner/buyer sessions once per request. No cookie, no database read. */
export const loadSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  const session: { owner: { email: string } | null; buyer: CustomerRow | null } = { owner: null, buyer: null };
  const header = c.req.header('cookie');
  const deps = c.get('deps');
  const ownerId = readCookie(header, COOKIE.owner);
  if (ownerId) {
    const s = await lookupSession(c.env, deps, 'owner', ownerId);
    if (s) session.owner = { email: s.email };
  }
  const buyerId = readCookie(header, COOKIE.buyer);
  if (buyerId) {
    const s = await lookupSession(c.env, deps, 'buyer', buyerId);
    if (s?.customerId) {
      const r = await c.env.DB
        .prepare("SELECT id, name, phone, email, buyer_type, business_name, gstin, state_code, address, wholesale_status, reject_reason, created_at FROM customers WHERE id = ? AND anonymised_at IS NULL")
        .bind(s.customerId)
        .first<Record<string, string | null>>();
      if (r) session.buyer = rowToCustomer(r);
    }
  }
  c.set('session', session);
  await next();
};

export const requireOwner: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!getSession(c).owner) throw fail('UNAUTHENTICATED', 'Please sign in.');
  await next();
};
export const requireBuyer: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!getSession(c).buyer) throw fail('UNAUTHENTICATED', 'Please sign in.');
  await next();
};
