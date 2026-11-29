import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { WholesaleRegisterSchema } from '../../src/shared/schemas';
import { getNow, getSession } from '../context';
import type { AppEnv } from '../env';
import { fail } from '../lib/errors';
import { randomToken } from '../lib/crypto';
import { parseBody } from '../lib/validate';
import { COOKIE, readCookie, setSessionCookie } from '../middleware/session';
import { normEmail, requestOtp, revokeSession, toDbRole, verifyOtp } from '../services/auth';
import { rateLimit } from '../services/rateLimit';

const RoleSchema = z.enum(['admin', 'wholesale']);
const OtpRequestSchema = z.object({ email: z.string().trim().email('Valid email required'), role: RoleSchema });
const OtpVerifySchema = OtpRequestSchema.extend({ otp: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code') });

const ipOf = (c: Context<AppEnv>): string => c.req.header('cf-connecting-ip') ?? 'unknown';

export const authRoutes = new Hono<AppEnv>()
  .post('/auth/otp', async (c) => {
    const body = await parseBody(c, OtpRequestSchema);
    const r = await requestOtp(c.env, c.get('deps'), { email: body.email, role: body.role, ip: ipOf(c) });
    return c.json({ ok: true, devOtpHint: r.devCode ?? '' });
  })
  .post('/auth/verify', async (c) => {
    const body = await parseBody(c, OtpVerifySchema);
    const s = await verifyOtp(c.env, c.get('deps'), { email: body.email, code: body.otp, role: body.role, ip: ipOf(c) });
    const maxAge = Math.floor((new Date(s.expiresAt).getTime() - getNow(c).getTime()) / 1000);
    c.header('set-cookie', setSessionCookie(c.env, s.role, s.sessionId, maxAge));
    c.header('cache-control', 'no-store');
    return c.json({ ok: true, email: s.email, ...(s.buyer ? { buyer: s.buyer } : {}) });
  })
  .post('/auth/logout', async (c) => {
    const role = toDbRole((await parseBody(c, z.object({ role: RoleSchema }))).role);
    const id = readCookie(c.req.header('cookie'), COOKIE[role]);
    if (id) await revokeSession(c.env, c.get('deps'), id);
    c.header('set-cookie', setSessionCookie(c.env, role, '', 0));
    return c.json({ ok: true });
  })
  .post('/wholesale/register', async (c) => {
    const now = getNow(c);
    await rateLimit(c.env.DB, `wreg:ip:${ipOf(c)}`, 5, 3600, now);
    const input = await parseBody(c, WholesaleRegisterSchema);
    const email = normEmail(input.email);
    const existing = await c.env.DB.prepare('SELECT id, buyer_type, wholesale_status FROM customers WHERE email = ?').bind(email).first<{ id: string; buyer_type: string; wholesale_status: string | null }>();
    const at = now.toISOString();
    let id: string;
    if (!existing) {
      id = `cust_${randomToken(9)}`;
      await c.env.DB
        .prepare("INSERT INTO customers (id, name, phone, email, buyer_type, business_name, gstin, state_code, address, wholesale_status, created_at) VALUES (?, ?, ?, ?, 'wholesale', ?, ?, ?, ?, 'pending', ?)")
        .bind(id, input.ownerName, input.phone, email, input.businessName, input.gstin, input.stateCode, input.address, at)
        .run();
    } else if (existing.buyer_type === 'wholesale' && existing.wholesale_status !== 'rejected') {
      throw fail('VALIDATION', 'This email is already registered. Sign in with a code instead.', 'email');
    } else {
      id = existing.id; // retail guest or previously rejected: (re)apply
      await c.env.DB
        .prepare("UPDATE customers SET name = ?, phone = ?, buyer_type = 'wholesale', business_name = ?, gstin = ?, state_code = ?, address = ?, wholesale_status = 'pending', reject_reason = NULL, approved_at = NULL WHERE id = ?")
        .bind(input.ownerName, input.phone, input.businessName, input.gstin, input.stateCode, input.address, id)
        .run();
    }
    // Registering does not sign anyone in: the email is unproven until they enter an OTP.
    return c.json({ id, name: input.ownerName, phone: input.phone, email, buyerType: 'wholesale', businessName: input.businessName, gstin: input.gstin, stateCode: input.stateCode, address: input.address, wholesaleStatus: 'pending', createdAt: at }, 201);
  })
  .get('/wholesale/me', (c) => {
    c.header('cache-control', 'private, no-store');
    // Orders and quote requests join in W5/W6; the shape is final.
    return c.json({ buyer: getSession(c).buyer, orders: [], quotes: [] });
  });
