import type { EmailMessage, EmailSender } from "../../application/ports.js";

const BREVO_ENDPOINT = "https://api.brevo.com/v3/smtp/email";

/**
 * Brevo transactional email over the REST API (fetch, no SDK — §2). Render's
 * free plan blocks SMTP, so HTTPS is the only option. The sender address must
 * be a validated sender in the Brevo account.
 */
export class BrevoEmailSender implements EmailSender {
  constructor(
    private readonly apiKey: string,
    private readonly fromEmail: string,
    private readonly fromName = "PujaLive",
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async send(message: EmailMessage): Promise<void> {
    const response = await this.fetchImpl(BREVO_ENDPOINT, {
      method: "POST",
      headers: {
        accept: "application/json",
        "api-key": this.apiKey,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sender: { email: this.fromEmail, name: this.fromName },
        to: [{ email: message.to }],
        subject: message.subject,
        textContent: message.text,
        ...(message.html ? { htmlContent: message.html } : {}),
      }),
    });
    if (!response.ok) {
      // Status only: the response body may echo request data — never log it.
      const err = new Error(`brevo send failed: HTTP ${response.status}`) as Error & {
        status?: number;
      };
      err.status = response.status;
      throw err;
    }
  }
}
