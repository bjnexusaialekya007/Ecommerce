import { fail } from '../lib/errors';
import type { FetchFn } from './turnstile';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}
export interface MailEnv {
  ENVIRONMENT: string;
  RESEND_API_KEY?: string;
  MAIL_FROM?: string;
}
export type SendEmail = (env: MailEnv, msg: MailMessage) => Promise<void>;

/** Default sender: Resend over HTTPS. Without a key it is a no-op in `local` and a hard failure elsewhere. */
export const sendEmailViaResend = (fetchFn: FetchFn): SendEmail => async (env, msg) => {
  if (!env.RESEND_API_KEY || !env.MAIL_FROM) {
    if (env.ENVIRONMENT === 'local') return;
    throw fail('SERVER', 'Email is not configured.');
  }
  const res = await fetchFn('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: env.MAIL_FROM, to: [msg.to], subject: msg.subject, text: msg.text }),
  });
  if (!res.ok) throw fail('SERVER', 'Could not send email.');
};
