import { clientConfig } from '../../src/config/client.config';
import { fail } from '../lib/errors';
import { hmacHex, randomCode, randomToken, safeEqual } from '../lib/crypto';
import type { CustomerRow, Deps } from '../context';
import type { Env } from '../env';
import { rateLimit } from './rateLimit';

export type ApiRole = 'admin' | 'wholesale';
export type DbRole = 'owner' | 'buyer';
export const toDbRole = (r: ApiRole): DbRole => (r === 'admin' ? 'owner' : 'buyer');

export const OTP_TTL_MS = 10 * 60_000;
export const OTP_MAX_ATTEMPTS = 5;
const SESSION_TTL_MS: Record<DbRole, number> = { owner: 12 * 3600_000, buyer: 14 * 86_400_000 };
const BAD_CODE = 'That code is invalid or has expired. Request a new one.';

export const normEmail = (e: string): string => e.trim().toLowerCase();
export const isoPlus = (d: Date, ms: number): string => new Date(d.getTime() + ms).toISOString();

export function pepper(env: Env): string {
  if (env.SESSION_PEPPER) return env.SESSION_PEPPER;
  if (env.ENVIRONMENT === 'local') return 'local-dev-pepper-not-a-secret';
  throw fail('SERVER', 'Server is not configured.');
}

export const isOwnerEmail = (email: string): boolean => clientConfig.adminAllowlist.some((a) => normEmail(a) === email);

export async function findBuyer(db: D1Database, email: string): Promise<CustomerRow | null> {
  const r = await db
    .prepare("SELECT id, name, phone, email, buyer_type, business_name, gstin, state_code, address, wholesale_status, reject_reason, created_at FROM customers WHERE email = ? AND buyer_type = 'wholesale' AND anonymised_at IS NULL")
    .bind(email)
    .first<Record<string, string | null>>();
  return r ? rowToCustomer(r) : null;
}

export function rowToCustomer(r: Record<string, string | null>): CustomerRow {
  return {
    id: r.id!, name: r.name!, phone: r.phone!, email: r.email!, buyerType: r.buyer_type as 'retail' | 'wholesale', stateCode: r.state_code!, createdAt: r.created_at!,
    ...(r.business_name ? { businessName: r.business_name } : {}),
    ...(r.gstin ? { gstin: r.gstin } : {}),
    ...(r.address ? { address: r.address } : {}),
    ...(r.wholesale_status ? { wholesaleStatus: r.wholesale_status as 'pending' | 'approved' | 'rejected' } : {}),
    ...(r.reject_reason ? { rejectReason: r.reject_reason } : {}),
  };
}

/**
 * Always resolves the same way for known and unknown emails (no account enumeration).
 * Returns the code only so a local dev server can show it; never returned outside `local`.
 */
export async function requestOtp(env: Env, deps: Deps, input: { email: string; role: ApiRole; ip: string }): Promise<{ sent: boolean; devCode?: string }> {
  const now = deps.now();
  const email = normEmail(input.email);
  const role = toDbRole(input.role);
  await rateLimit(env.DB, `otp:ip:${input.ip}`, 10, 3600, now);
  await rateLimit(env.DB, `otp:email:${email}`, 3, 900, now);

  const allowed = role === 'owner' ? isOwnerEmail(email) : (await findBuyer(env.DB, email)) !== null;
  if (!allowed) return { sent: false };

  const code = randomCode();
  const id = `otp_${randomToken(12)}`;
  const codeHash = await hmacHex(pepper(env), `${id}:${code}`);
  const at = now.toISOString();
  await env.DB.batch([
    env.DB.prepare('UPDATE otp SET consumed_at = ? WHERE email = ? AND role = ? AND consumed_at IS NULL').bind(at, email, role),
    env.DB.prepare('INSERT INTO otp (id, email, role, code_hash, expires_at, attempts, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)').bind(id, email, role, codeHash, isoPlus(now, OTP_TTL_MS), at),
  ]);
  await deps.sendEmail(env, { to: email, subject: 'Your sign-in code', text: `Your sign-in code is ${code}. It expires in 10 minutes. If you did not ask for it, ignore this email.` });
  return { sent: true, ...(env.ENVIRONMENT === 'local' ? { devCode: code } : {}) };
}

export async function verifyOtp(env: Env, deps: Deps, input: { email: string; code: string; role: ApiRole; ip: string }): Promise<{ sessionId: string; role: DbRole; email: string; expiresAt: string; buyer: CustomerRow | null }> {
  const now = deps.now();
  const email = normEmail(input.email);
  const role = toDbRole(input.role);
  await rateLimit(env.DB, `verify:ip:${input.ip}`, 30, 900, now);
  await rateLimit(env.DB, `verify:email:${email}`, 10, 900, now);

  const row = await env.DB
    .prepare('SELECT id, code_hash, expires_at FROM otp WHERE email = ? AND role = ? AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1')
    .bind(email, role)
    .first<{ id: string; code_hash: string; expires_at: string }>();
  if (!row || row.expires_at <= now.toISOString()) throw fail('UNAUTHENTICATED', BAD_CODE, 'otp');

  // Count the attempt first, atomically; the 6th try on one code is refused even if correct.
  const bumped = await env.DB.prepare('UPDATE otp SET attempts = attempts + 1 WHERE id = ? AND attempts < ? AND consumed_at IS NULL RETURNING attempts').bind(row.id, OTP_MAX_ATTEMPTS).first<{ attempts: number }>();
  if (!bumped) throw fail('UNAUTHENTICATED', BAD_CODE, 'otp');

  const expected = await hmacHex(pepper(env), `${row.id}:${input.code.trim()}`);
  if (!safeEqual(expected, row.code_hash)) throw fail('UNAUTHENTICATED', BAD_CODE, 'otp');

  // Single use: only one concurrent verifier can flip consumed_at.
  const used = await env.DB.prepare('UPDATE otp SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL').bind(now.toISOString(), row.id).run();
  if (used.meta.changes !== 1) throw fail('UNAUTHENTICATED', BAD_CODE, 'otp');

  let buyer: CustomerRow | null = null;
  if (role === 'owner') {
    if (!isOwnerEmail(email)) throw fail('FORBIDDEN', 'Not authorised.');
  } else {
    buyer = await findBuyer(env.DB, email);
    if (!buyer) throw fail('FORBIDDEN', 'Not authorised.');
  }
  const sessionId = randomToken(32);
  const expiresAt = isoPlus(now, SESSION_TTL_MS[role]);
  await env.DB
    .prepare('INSERT INTO sessions (id_hash, role, email, customer_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(await hmacHex(pepper(env), sessionId), role, email, buyer?.id ?? null, expiresAt, now.toISOString())
    .run();
  return { sessionId, role, email, expiresAt, buyer };
}

export async function lookupSession(env: Env, deps: Deps, role: DbRole, sessionId: string): Promise<{ email: string; customerId: string | null } | null> {
  const idHash = await hmacHex(pepper(env), sessionId);
  const r = await env.DB
    .prepare('SELECT email, customer_id FROM sessions WHERE id_hash = ? AND role = ? AND revoked_at IS NULL AND expires_at > ?')
    .bind(idHash, role, deps.now().toISOString())
    .first<{ email: string; customer_id: string | null }>();
  if (!r) return null;
  // Owner access is re-checked against the allowlist on every request, so removing an email locks it out at once.
  if (role === 'owner' && !isOwnerEmail(r.email)) return null;
  return { email: r.email, customerId: r.customer_id };
}

export async function revokeSession(env: Env, deps: Deps, sessionId: string): Promise<void> {
  await env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL').bind(deps.now().toISOString(), await hmacHex(pepper(env), sessionId)).run();
}
