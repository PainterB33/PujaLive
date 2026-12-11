import { aliasBaseFromName, normalizeEmail, validateRegistrationInput } from "../domain/auth.js";
import { ERROR_CODES, type ErrorCode } from "../domain/errors.js";
import { UseCaseError } from "./errors.js";
import type { Clock, PasswordHasher, RandomSource, SessionTokens } from "./ports.js";

/**
 * Auth use cases (§5.6): register, login, logout, current user, demo login.
 * Sessions are opaque tokens stored as SHA-256 hashes in the database;
 * the raw token only ever lives in the HttpOnly cookie.
 */

export interface AuthUserRecord {
  id: string;
  name: string;
  alias: string;
  email: string;
  passwordHash: string | null;
  isDemo: boolean;
  /** Null until the owner opens the verification link (RN-11, RF-013). */
  emailVerifiedAt?: Date | null;
}

/** Public user shape returned by auth endpoints (own account data). */
export interface PublicUser {
  id: string;
  name: string;
  alias: string;
  email: string;
  isDemo: boolean;
}

export interface UserRepository {
  findByEmail(email: string): Promise<AuthUserRecord | null>;
  findById(id: string): Promise<AuthUserRecord | null>;
  aliasExists(alias: string): Promise<boolean>;
  create(input: {
    name: string;
    alias: string;
    email: string;
    passwordHash: string | null;
    isDemo: boolean;
  }): Promise<AuthUserRecord>;
  findDemoUser(): Promise<AuthUserRecord | null>;
}

export interface SessionRepository {
  create(input: { userId: string; tokenHash: string; expiresAt: Date }): Promise<void>;
  findUserByTokenHash(tokenHash: string, now: Date): Promise<PublicUser | null>;
  deleteByTokenHash(tokenHash: string): Promise<void>;
}

export interface AuthResult {
  user: PublicUser;
  /** Raw token for the session cookie; never persisted nor returned in the body. */
  sessionToken: string;
}

export class AuthError extends UseCaseError {
  constructor(code: ErrorCode, statusCode: number, field?: string) {
    super(code, statusCode, field);
    this.name = "AuthError";
  }
}

export interface AuthServiceDeps {
  users: UserRepository;
  sessions: SessionRepository;
  passwords: PasswordHasher;
  tokens: SessionTokens;
  clock: Clock;
  random: RandomSource;
  sessionTtlMs: number;
  demoModeEnabled: boolean;
}

const ALIAS_MAX_ATTEMPTS = 10;
const ALIAS_SUFFIX_MIN = 1000;
const ALIAS_SUFFIX_SPAN = 9000;

function toPublicUser(user: AuthUserRecord): PublicUser {
  return {
    id: user.id,
    name: user.name,
    alias: user.alias,
    email: user.email,
    isDemo: user.isDemo,
  };
}

function isAliasUniqueViolation(error: unknown): boolean {
  const pgError = error as { code?: string; constraint?: string };
  return pgError.code === "23505" && pgError.constraint === "users_alias_unique";
}

export class AuthService {
  constructor(private readonly deps: AuthServiceDeps) {}

  async register(input: { name: string; email: string; password: string }): Promise<AuthResult> {
    const issues = validateRegistrationInput(input);
    if (issues.length > 0) {
      throw new AuthError(ERROR_CODES.VALIDATION_ERROR, 400, issues[0]?.field);
    }

    const email = normalizeEmail(input.email);
    if (await this.deps.users.findByEmail(email)) {
      throw new AuthError(ERROR_CODES.EMAIL_ALREADY_REGISTERED, 409, "email");
    }

    const passwordHash = await this.deps.passwords.hash(input.password);
    const user = await this.createUserWithAlias({
      name: input.name.trim(),
      email,
      passwordHash,
      isDemo: false,
    });
    return this.startSession(user);
  }

  async login(input: { email: string; password: string }): Promise<AuthResult> {
    const email = normalizeEmail(input.email);
    const user = await this.deps.users.findByEmail(email);
    if (!user || user.passwordHash === null) {
      throw new AuthError(ERROR_CODES.INVALID_CREDENTIALS, 401);
    }
    const ok = await this.deps.passwords.verify(user.passwordHash, input.password);
    if (!ok) {
      throw new AuthError(ERROR_CODES.INVALID_CREDENTIALS, 401);
    }
    return this.startSession(user);
  }

  async logout(sessionToken: string | undefined): Promise<void> {
    if (!sessionToken) return;
    await this.deps.sessions.deleteByTokenHash(this.deps.tokens.hash(sessionToken));
  }

  async getUserByToken(sessionToken: string | undefined): Promise<PublicUser | null> {
    if (!sessionToken) return null;
    return this.deps.sessions.findUserByTokenHash(
      this.deps.tokens.hash(sessionToken),
      this.deps.clock.now(),
    );
  }

  /**
   * Demo login (§7): only when DEMO_MODE_ENABLED; demo accounts have no
   * password. Self-heals: if no demo user exists yet (fresh or wiped DB),
   * one is created on the fly so guest login never depends on the seed.
   */
  async enterDemo(): Promise<AuthResult> {
    if (!this.deps.demoModeEnabled) {
      throw new AuthError(ERROR_CODES.DEMO_MODE_DISABLED, 403);
    }
    let user = await this.deps.users.findDemoUser();
    if (!user) {
      user = await this.ensureDemoUser();
    }
    return this.startSession(user);
  }

  /**
   * Creates the fallback demo account. Uses an email/alias base outside the
   * seed's fixed set so a later `npm run seed` cannot collide with it.
   */
  private async ensureDemoUser(): Promise<AuthUserRecord> {
    try {
      return await this.createUserWithAlias({
        name: "Demo Guest",
        email: "demo-guest@pujalive.local",
        passwordHash: null,
        isDemo: true,
      });
    } catch (error) {
      // Lost a creation race or the email is taken: reuse whoever won.
      if ((error as { code?: string }).code === "23505") {
        const existing = await this.deps.users.findDemoUser();
        if (existing) return existing;
      }
      throw error;
    }
  }

  private async createUserWithAlias(input: {
    name: string;
    email: string;
    passwordHash: string | null;
    isDemo: boolean;
  }): Promise<AuthUserRecord> {
    const base = aliasBaseFromName(input.name);
    for (let attempt = 0; attempt < ALIAS_MAX_ATTEMPTS; attempt++) {
      const suffix = ALIAS_SUFFIX_MIN + this.deps.random.int(ALIAS_SUFFIX_SPAN);
      const alias = `${base}-${suffix}`;
      if (await this.deps.users.aliasExists(alias)) continue;
      try {
        return await this.deps.users.create({ ...input, alias });
      } catch (error) {
        if (isAliasUniqueViolation(error)) continue;
        throw error;
      }
    }
    throw new AuthError(ERROR_CODES.INTERNAL_ERROR, 500);
  }

  private async startSession(user: AuthUserRecord): Promise<AuthResult> {
    const { token, tokenHash } = this.deps.tokens.issue();
    const expiresAt = new Date(this.deps.clock.now().getTime() + this.deps.sessionTtlMs);
    await this.deps.sessions.create({ userId: user.id, tokenHash, expiresAt });
    return { user: toPublicUser(user), sessionToken: token };
  }
}
