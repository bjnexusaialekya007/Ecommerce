import type { Context } from 'hono';
import type { AppEnv } from './env';

export interface Deps {
  now: () => Date;
}
export const defaultDeps: Deps = { now: () => new Date() };

export const getNow = (c: Context<AppEnv>): Date => c.get('deps').now();

/**
 * Who is asking. W4 (auth) replaces this with the real session lookup.
 * Until then nobody is an approved wholesale buyer, so wholesale data is never returned.
 */
export interface BuyerContext {
  approvedWholesale: boolean;
}
export const getBuyer = (_c: Context<AppEnv>): BuyerContext => ({ approvedWholesale: false });
