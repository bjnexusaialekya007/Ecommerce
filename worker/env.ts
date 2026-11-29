/// <reference types="@cloudflare/workers-types" />
// Worker bindings. D1/R2/secrets are added in later phases (W2+); W1 needs only vars.
export interface Env {
  ENVIRONMENT: 'local' | 'staging' | 'production';
  DB: D1Database;
  SESSION_PEPPER?: string; // secret; required outside local
  TURNSTILE_SECRET?: string; // secret
  RESEND_API_KEY?: string; // secret
  MAIL_FROM?: string;
  RAZORPAY_KEY_ID?: string; // public key id
  RAZORPAY_KEY_SECRET?: string; // secret
  RAZORPAY_WEBHOOK_SECRET?: string; // secret
  ASSETS?: { fetch(req: Request): Promise<Response> };
}
export type AppVars = { requestId: string; deps: import('./context').Deps; session: import('./context').SessionInfo };
export type AppEnv = { Bindings: Env; Variables: AppVars };
