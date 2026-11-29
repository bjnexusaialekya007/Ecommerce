import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { clientConfig } from '../src/config/client.config';
import { createApp } from './index';
import { makeDeps } from './context';
import { requireOwner } from './middleware/session';
import { sendEmailViaResend } from './services/mail';
import { rateLimit } from './services/rateLimit';
import { verifyTurnstile } from './services/turnstile';
import { createTestDb, type TestDb } from './test/d1';

const OWNER = clientConfig.adminAllowlist[0]!;
const GSTIN = '36AABCU9603R1ZO';
let t: TestDb;
let clock = new Date('2026-11-24T06:30:00.000Z');
let mails: Array<{ to: string; subject: string; text: string }> = [];
const app = createApp(
  (api) => api.get('/owner-only', requireOwner, (c) => c.json({ ok: true })),
  { now: () => clock, sendEmail: async (_e, m) => { mails.push(m); } },
);

let ipCounter = 0;
const call = (method: string, path: string, body?: unknown, cookie?: string, ip?: string) =>
  app.request(`http://x.test/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', origin: 'http://x.test', 'cf-connecting-ip': ip ?? `10.0.0.${++ipCounter % 250}`, ...(cookie ? { cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, t.env);
const cookieOf = (res: Response) => (res.headers.get('set-cookie') ?? '').split(';')[0]!;
const codeFromMail = () => /(\d{6})/.exec(mails.at(-1)!.text)![1]!;

async function loginOwner(): Promise<string> {
  await call('POST', '/auth/otp', { email: OWNER, role: 'admin' });
  const res = await call('POST', '/auth/verify', { email: OWNER, role: 'admin', otp: codeFromMail() });
  expect(res.status).toBe(200);
  return cookieOf(res);
}

beforeAll(async () => { t = await createTestDb(); }, 60_000);
afterAll(async () => t?.dispose());
beforeEach(async () => {
  clock = new Date('2026-11-24T06:30:00.000Z');
  mails = [];
  await t.DB.prepare('delete from rate_limits').run();
  await t.DB.prepare('delete from otp').run();
  await t.DB.prepare('delete from sessions').run();
});

describe('W4 owner email-OTP login', () => {
  it('allowlisted email gets a 6-digit code by email and a hardened session cookie', async () => {
    const req = await call('POST', '/auth/otp', { email: OWNER.toUpperCase(), role: 'admin' });
    expect(req.status).toBe(200);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.to).toBe(OWNER);
    expect(codeFromMail()).toMatch(/^\d{6}$/);
    const ver = await call('POST', '/auth/verify', { email: OWNER, role: 'admin', otp: codeFromMail() });
    expect(ver.status).toBe(200);
    expect(await ver.json()).toEqual({ ok: true, email: OWNER });
    const sc = ver.headers.get('set-cookie')!;
    expect(sc).toMatch(/^sid_owner=[A-Za-z0-9_-]{40,}/);
    expect(sc).toContain('HttpOnly');
    expect(sc).toContain('SameSite=Lax');
    expect(ver.headers.get('cache-control')).toBe('no-store');
  });

  it('protected routes need the session; garbage cookies are rejected', async () => {
    expect((await call('GET', '/owner-only')).status).toBe(401);
    expect((await call('GET', '/owner-only', undefined, 'sid_owner=not-a-real-session')).status).toBe(401);
    const cookie = await loginOwner();
    expect((await call('GET', '/owner-only', undefined, cookie)).status).toBe(200);
  });

  it('stores only hashes: neither the code nor the session id is in the database', async () => {
    const cookie = await loginOwner();
    const id = cookie.split('=')[1]!;
    const dump = JSON.stringify([(await t.DB.prepare('select * from sessions').all()).results, (await t.DB.prepare('select * from otp').all()).results]);
    expect(dump).not.toContain(id);
    expect(dump).not.toContain(`"${codeFromMail()}"`);
  });

  it('an unknown or non-allowlisted email looks identical and sends nothing', async () => {
    const known = await (await call('POST', '/auth/otp', { email: OWNER, role: 'admin' })).json();
    mails = [];
    const res = await call('POST', '/auth/otp', { email: 'stranger@example.com', role: 'admin' });
    expect(res.status).toBe(200);
    expect(Object.keys(await res.json() as object).sort()).toEqual(Object.keys(known as object).sort());
    expect(mails).toHaveLength(0);
    const n = await t.DB.prepare("select count(*) n from otp where email = 'stranger@example.com'").first<{ n: number }>();
    expect(n!.n).toBe(0);
    const wrongRole = await call('POST', '/auth/otp', { email: OWNER, role: 'wholesale' });
    expect(wrongRole.status).toBe(200);
    expect(mails).toHaveLength(0);
  });

  it('wrong code is 401; after 5 tries even the right code is refused', async () => {
    await call('POST', '/auth/otp', { email: OWNER, role: 'admin' });
    const good = codeFromMail();
    const bad = good === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      const r = await call('POST', '/auth/verify', { email: OWNER, role: 'admin', otp: bad });
      expect(r.status).toBe(401);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('UNAUTHENTICATED');
    }
    expect((await call('POST', '/auth/verify', { email: OWNER, role: 'admin', otp: good })).status).toBe(401);
  });

  it('a code works once (replay refused) and expires after 10 minutes', async () => {
    await call('POST', '/auth/otp', { email: OWNER, role: 'admin' });
    const code = codeFromMail();
    expect((await call('POST', '/auth/verify', { email: OWNER, role: 'admin', otp: code })).status).toBe(200);
    expect((await call('POST', '/auth/verify', { email: OWNER, role: 'admin', otp: code })).status).toBe(401);
    await call('POST', '/auth/otp', { email: OWNER, role: 'admin' });
    const late = codeFromMail();
    clock = new Date(clock.getTime() + 10 * 60_000 + 1000);
    expect((await call('POST', '/auth/verify', { email: OWNER, role: 'admin', otp: late })).status).toBe(401);
  });

  it('requesting a new code invalidates the previous one', async () => {
    await call('POST', '/auth/otp', { email: OWNER, role: 'admin' });
    const first = codeFromMail();
    await call('POST', '/auth/otp', { email: OWNER, role: 'admin' });
    const second = codeFromMail();
    if (first !== second) expect((await call('POST', '/auth/verify', { email: OWNER, role: 'admin', otp: first })).status).toBe(401);
    expect((await call('POST', '/auth/verify', { email: OWNER, role: 'admin', otp: second })).status).toBe(200);
  });

  it('rejects malformed input with the VALIDATION envelope', async () => {
    for (const [p, b] of [['/auth/otp', { email: 'nope', role: 'admin' }], ['/auth/otp', { email: OWNER, role: 'root' }], ['/auth/verify', { email: OWNER, role: 'admin', otp: '12' }]] as const) {
      const r = await call('POST', p, b);
      expect(r.status).toBe(400);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('VALIDATION');
    }
  });

  it('sessions expire after 12 hours (owner) and logout revokes server-side', async () => {
    const cookie = await loginOwner();
    clock = new Date(clock.getTime() + 11 * 3600_000);
    expect((await call('GET', '/owner-only', undefined, cookie)).status).toBe(200);
    const out = await call('POST', '/auth/logout', { role: 'admin' }, cookie);
    expect(out.status).toBe(200);
    expect(out.headers.get('set-cookie')).toContain('Max-Age=0');
    expect((await call('GET', '/owner-only', undefined, cookie)).status).toBe(401); // old cookie is dead even if kept
    clock = new Date(clock.getTime() + 2 * 3600_000);
    const c2 = await loginOwner();
    clock = new Date(clock.getTime() + 12 * 3600_000 + 1000);
    expect((await call('GET', '/owner-only', undefined, c2)).status).toBe(401);
  });
});

describe('W4 rate limits', () => {
  it('limits OTP requests per email (3 per 15 min) and resets in the next window', async () => {
    for (let i = 0; i < 3; i++) expect((await call('POST', '/auth/otp', { email: OWNER, role: 'admin' })).status).toBe(200);
    const r = await call('POST', '/auth/otp', { email: OWNER, role: 'admin' });
    expect(r.status).toBe(429);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe('RATE_LIMITED');
    clock = new Date(clock.getTime() + 15 * 60_000);
    expect((await call('POST', '/auth/otp', { email: OWNER, role: 'admin' })).status).toBe(200);
  });

  it('limits one IP across many emails (10 per hour), including unknown emails', async () => {
    for (let i = 0; i < 10; i++) expect((await call('POST', '/auth/otp', { email: `u${i}@example.com`, role: 'admin' }, undefined, '9.9.9.9')).status).toBe(200);
    expect((await call('POST', '/auth/otp', { email: 'u11@example.com', role: 'admin' }, undefined, '9.9.9.9')).status).toBe(429);
  });

  it('rateLimit counts atomically under concurrency', async () => {
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => rateLimit(t.DB, 'race', 5, 60, clock)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(3);
  });
});

describe('W4 wholesale register, login and live approval', () => {
  const reg = { businessName: 'Sri Sai Traders', ownerName: 'Ravi K', gstin: GSTIN, phone: '9876543210', email: 'ravi@srisai.example', stateCode: '36', address: 'Shop 4, Begum Bazaar, Hyderabad' };

  it('register creates a pending buyer without signing anyone in; duplicates and bad GSTIN are refused', async () => {
    const res = await call('POST', '/wholesale/register', reg);
    expect(res.status).toBe(201);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(await res.json()).toMatchObject({ email: reg.email, buyerType: 'wholesale', wholesaleStatus: 'pending' });
    expect((await call('POST', '/wholesale/register', reg)).status).toBe(400);
    expect((await call('POST', '/wholesale/register', { ...reg, email: 'x@y.example', gstin: '36AABCU9603R1ZZ' })).status).toBe(400);
    expect(await (await call('GET', '/wholesale/me')).json()).toEqual({ buyer: null, orders: [], quotes: [] });
  });

  it('pending buyer can sign in but sees no wholesale data; approval takes effect on the next request', async () => {
    await t.DB.prepare("update customers set wholesale_status='pending' where email = ?").bind(reg.email).run();
    await call('POST', '/auth/otp', { email: reg.email, role: 'wholesale' });
    const ver = await call('POST', '/auth/verify', { email: reg.email, role: 'wholesale', otp: codeFromMail() });
    expect(ver.status).toBe(200);
    expect(((await ver.json()) as { buyer: { wholesaleStatus: string } }).buyer.wholesaleStatus).toBe('pending');
    const cookie = cookieOf(ver);
    expect(cookie).toMatch(/^sid_buyer=/);

    const before = await call('GET', '/catalog', undefined, cookie);
    expect(await before.text()).not.toContain('wholesalePricePaise');
    expect(before.headers.get('cache-control')).toContain('public');

    await t.DB.prepare("update customers set wholesale_status='approved', approved_at=? where email = ?").bind(clock.toISOString(), reg.email).run();
    const after = await call('GET', '/catalog', undefined, cookie);
    expect(after.headers.get('cache-control')).toBe('private, no-store');
    expect(await after.text()).toContain('"wholesalePricePaise":6800');
    const q = (await (await call('POST', '/cart/quote', { lines: [{ skuId: 'sku-ab-200', qty: 10 }], mode: 'pickup', stateCode: '36' }, cookie)).json()) as { lines: Array<{ unitPaise: number }> };
    expect(q.lines[0]!.unitPaise).toBe(6800);

    // the same quote without the cookie still gets the retail price
    const anon = (await (await call('POST', '/cart/quote', { lines: [{ skuId: 'sku-ab-200', qty: 10 }], mode: 'pickup', stateCode: '36' })).json()) as { lines: Array<{ unitPaise: number }> };
    expect(anon.lines[0]!.unitPaise).toBe(9500);

    await t.DB.prepare("update customers set wholesale_status='rejected', reject_reason='GST mismatch' where email = ?").bind(reg.email).run();
    expect(await (await call('GET', '/catalog', undefined, cookie)).text()).not.toContain('wholesalePricePaise');
    const me = (await (await call('GET', '/wholesale/me', undefined, cookie)).json()) as { buyer: { wholesaleStatus: string; rejectReason: string } };
    expect(me.buyer).toMatchObject({ wholesaleStatus: 'rejected', rejectReason: 'GST mismatch' });
  });

  it('a buyer cookie never grants owner access, and an owner cookie is not a buyer', async () => {
    await call('POST', '/auth/otp', { email: reg.email, role: 'wholesale' });
    const ver = await call('POST', '/auth/verify', { email: reg.email, role: 'wholesale', otp: codeFromMail() });
    const buyerSid = cookieOf(ver).split('=')[1]!;
    expect((await call('GET', '/owner-only', undefined, `sid_buyer=${buyerSid}`)).status).toBe(401);
    expect((await call('GET', '/owner-only', undefined, `sid_owner=${buyerSid}`)).status).toBe(401);
  });

  it('a rejected buyer can re-apply (back to pending); wholesale OTP for an unregistered email sends nothing', async () => {
    const res = await call('POST', '/wholesale/register', { ...reg, businessName: 'Sri Sai Traders Pvt' });
    expect(res.status).toBe(201);
    const row = await t.DB.prepare('select wholesale_status s, reject_reason r from customers where email = ?').bind(reg.email).first<{ s: string; r: string | null }>();
    expect(row).toEqual({ s: 'pending', r: null });
    mails = [];
    await call('POST', '/auth/otp', { email: 'nobody@example.com', role: 'wholesale' });
    expect(mails).toHaveLength(0);
  });
});

describe('W4 Turnstile and email senders', () => {
  const ok = (success: boolean) => async () => new Response(JSON.stringify({ success }), { status: 200 });
  it('accepts a good token, rejects a bad one, and fails closed on errors or missing secret', async () => {
    await expect(verifyTurnstile({ token: 't', secret: 's', environment: 'production', fetchFn: ok(true) })).resolves.toBeUndefined();
    await expect(verifyTurnstile({ token: 't', secret: 's', environment: 'production', fetchFn: ok(false) })).rejects.toMatchObject({ code: 'VALIDATION', field: 'turnstileToken' });
    await expect(verifyTurnstile({ token: 't', secret: 's', environment: 'production', fetchFn: async () => { throw new Error('net'); } })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(verifyTurnstile({ token: 't', secret: 's', environment: 'production', fetchFn: async () => new Response('x', { status: 500 }) })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(verifyTurnstile({ token: 't', environment: 'production', fetchFn: ok(true) })).rejects.toMatchObject({ code: 'SERVER' });
    await expect(verifyTurnstile({ token: 't', environment: 'local', fetchFn: ok(false) })).resolves.toBeUndefined();
  });

  it('sends the secret and client IP to Cloudflare', async () => {
    let seen: { url: string; body: string } | undefined;
    await verifyTurnstile({ token: 'tok', secret: 'sec', ip: '1.2.3.4', environment: 'production', fetchFn: async (u, i) => { seen = { url: u, body: String(i?.body) }; return new Response('{"success":true}'); } });
    expect(seen!.url).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
    expect(seen!.body).toContain('secret=sec');
    expect(seen!.body).toContain('response=tok');
    expect(seen!.body).toContain('remoteip=1.2.3.4');
  });

  it('Resend sender posts the right request, fails on non-2xx, and is a hard error unconfigured outside local', async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const send = sendEmailViaResend(async (u, i) => { seen = { url: u, init: i! }; return new Response('{}', { status: 200 }); });
    await send({ ENVIRONMENT: 'production', RESEND_API_KEY: 'k', MAIL_FROM: 'a@b.example' }, { to: 'c@d.example', subject: 's', text: 'x' });
    expect(seen!.url).toBe('https://api.resend.com/emails');
    expect((seen!.init.headers as Record<string, string>).authorization).toBe('Bearer k');
    expect(JSON.parse(String(seen!.init.body))).toMatchObject({ from: 'a@b.example', to: ['c@d.example'], subject: 's' });
    await expect(sendEmailViaResend(async () => new Response('', { status: 422 }))({ ENVIRONMENT: 'production', RESEND_API_KEY: 'k', MAIL_FROM: 'a@b.example' }, { to: 'c@d.example', subject: 's', text: 'x' })).rejects.toMatchObject({ code: 'SERVER' });
    await expect(send({ ENVIRONMENT: 'production' }, { to: 'c@d.example', subject: 's', text: 'x' })).rejects.toMatchObject({ code: 'SERVER' });
    await expect(send({ ENVIRONMENT: 'local' }, { to: 'c@d.example', subject: 's', text: 'x' })).resolves.toBeUndefined();
  });

  it('outside local, auth refuses to run without a session pepper (fails closed) and never returns the code', async () => {
    const prod = createApp(undefined, makeDeps({ now: () => clock, sendEmail: async (_e, m) => { mails.push(m); } }));
    const r = await prod.request('http://x.test/api/auth/otp', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://x.test' }, body: JSON.stringify({ email: OWNER, role: 'admin' }) }, { ...t.env, ENVIRONMENT: 'production' });
    expect(r.status).toBe(500);
    const r2 = await prod.request('http://x.test/api/auth/otp', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://x.test' }, body: JSON.stringify({ email: OWNER, role: 'admin' }) }, { ...t.env, ENVIRONMENT: 'production', SESSION_PEPPER: 'p'.repeat(32) });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ ok: true, devOtpHint: '' });
  });
});
