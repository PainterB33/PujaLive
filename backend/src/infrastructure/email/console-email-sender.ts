import type { EmailMessage, EmailSender } from "../../application/ports.js";

/**
 * ConsoleEmailSender: local/dev/test double (§3.2). Prints the full message —
 * including recipient and body — to stdout so the flow is inspectable without
 * a provider. Never use in production (EMAIL_PROVIDER=brevo there).
 */
export class ConsoleEmailSender implements EmailSender {
  send(message: EmailMessage): Promise<void> {
    console.log(`[email:console] to=${message.to} subject=${message.subject}\n${message.text}\n`);
    return Promise.resolve();
  }
}
