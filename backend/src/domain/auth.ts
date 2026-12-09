import type { FieldError } from "./errors.js";

/**
 * Account/credential rules (RF-001, §5.6). Pure module: no IO, no imports
 * outside the domain.
 */

export const AUTH_RULES = {
  NAME_MAX_LENGTH: 100,
  EMAIL_MAX_LENGTH: 254,
  PASSWORD_MIN_LENGTH: 8,
  PASSWORD_MAX_LENGTH: 128,
  /** Alias = slug(name) + "-" + numeric suffix; slug capped so alias stays short. */
  ALIAS_BASE_MAX_LENGTH: 30,
} as const;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Combining diacritical marks U+0300–U+036F, stripped after NFD normalization.
const DIACRITICS_PATTERN = new RegExp("[\\u0300-\\u036f]", "g");

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export interface RegistrationInput {
  name: string;
  email: string;
  password: string;
}

/**
 * Validates registration business rules. Returns every violation so the
 * caller can reject with the offending field(s).
 */
export function validateRegistrationInput(input: RegistrationInput): FieldError[] {
  const errors: FieldError[] = [];

  const name = input.name.trim();
  if (name.length === 0 || name.length > AUTH_RULES.NAME_MAX_LENGTH) {
    errors.push({ field: "name", params: { min: 1, max: AUTH_RULES.NAME_MAX_LENGTH } });
  }

  const email = normalizeEmail(input.email);
  if (
    email.length === 0 ||
    email.length > AUTH_RULES.EMAIL_MAX_LENGTH ||
    !EMAIL_PATTERN.test(email)
  ) {
    errors.push({ field: "email", params: { max: AUTH_RULES.EMAIL_MAX_LENGTH } });
  }

  if (
    input.password.length < AUTH_RULES.PASSWORD_MIN_LENGTH ||
    input.password.length > AUTH_RULES.PASSWORD_MAX_LENGTH
  ) {
    errors.push({
      field: "password",
      params: { min: AUTH_RULES.PASSWORD_MIN_LENGTH, max: AUTH_RULES.PASSWORD_MAX_LENGTH },
    });
  }

  return errors;
}

/**
 * Public alias base derived from the user's name (§5.6): lowercase ASCII
 * slug. The unique numeric suffix is appended by the application service.
 */
export function aliasBaseFromName(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(DIACRITICS_PATTERN, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, AUTH_RULES.ALIAS_BASE_MAX_LENGTH);
  return base.length > 0 ? base : "user";
}
