import type { Context } from 'hono';
import type { AppEnv } from './env';
import { sendEmailViaResend, type SendEmail } from './services/mail';
import type { FetchFn } from './services/turnstile';

export interface Deps {
  now: () => Date;
  fetch: FetchFn;
  sendEmail: SendEmail;
}
const realFetch: FetchFn = (input, init) => fetch(input, init);
export const defaultDeps: Deps = { now: () => new Date(), fetch: realFetch, sendEmail: sendEmailViaResend(realFetch) };

export const makeDeps = (over: Partial<Deps> = {}): Deps => {
  const fetchFn = over.fetch ?? realFetch;
  return { now: () => new Date(), fetch: fetchFn, sendEmail: sendEmailViaResend(fetchFn), ...over };
};

export const getNow = (c: Context<AppEnv>): Date => c.get('deps').now();

export interface CustomerRow {
  id: string;
  name: string;
  phone: string;
  email: string;
  buyerType: 'retail' | 'wholesale';
  businessName?: string;
  gstin?: string;
  stateCode: string;
  address?: string;
  wholesaleStatus?: 'pending' | 'approved' | 'rejected';
  rejectReason?: string;
  createdAt: string;
}
export interface SessionInfo {
  owner: { email: string } | null;
  buyer: CustomerRow | null;
}

/** Who is asking, resolved once per request by the session middleware. Approval is read live from D1. */
export const getSession = (c: Context<AppEnv>): SessionInfo => c.get('session');
export const getBuyer = (c: Context<AppEnv>): { approvedWholesale: boolean } => ({
  approvedWholesale: getSession(c).buyer?.wholesaleStatus === 'approved',
});
