import type { EmailSender } from "../../application/ports.js";
import type { EnvConfig } from "../../config/env.js";
import { BrevoEmailSender } from "./brevo-email-sender.js";
import { ConsoleEmailSender } from "./console-email-sender.js";

/**
 * Composition helper for the EmailSender port (§3.2): `brevo` in the cloud,
 * `console` locally and in tests. env.ts already guarantees the Brevo
 * variables are present when EMAIL_PROVIDER=brevo.
 */
export function createEmailSender(env: EnvConfig): EmailSender {
  if (env.EMAIL_PROVIDER === "brevo") {
    if (!env.BREVO_API_KEY || !env.EMAIL_FROM) {
      throw new Error("BREVO_API_KEY and EMAIL_FROM are required when EMAIL_PROVIDER=brevo");
    }
    return new BrevoEmailSender(env.BREVO_API_KEY, env.EMAIL_FROM);
  }
  return new ConsoleEmailSender();
}
