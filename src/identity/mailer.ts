/**
 * Where a login magic link goes once generated. Hosted mode has no SMTP
 * provider wired up yet (out of scope here — mail-provider choice is a
 * separate, not-yet-made decision); ConsoleMagicLinkMailer logs the link so
 * the flow is fully testable and operable by hand (copy the URL from
 * `docker compose logs`) until a real provider is plugged in here.
 */
export interface MagicLinkMailer {
  sendLoginLink(email: string, url: string): Promise<void>;
}

export function redactAuthUrl(url: string): string {
  return url.replace(/([?&]token=)([^&]+)/, (_match, prefix, val) => `${prefix}${String(val).slice(0, 4)}...[REDACTED]`);
}

export class ConsoleMagicLinkMailer implements MagicLinkMailer {
  async sendLoginLink(email: string, url: string): Promise<void> {
    console.log(`[auth] magic login link for ${email}: ${redactAuthUrl(url)}`);
  }
}
