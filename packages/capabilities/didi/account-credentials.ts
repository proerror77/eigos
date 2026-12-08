import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import type { Database, Sql } from '../../runtime/database.js';
import { registerStrictPrivateTable } from '../../runtime/owner-isolation.js';
import { didiTokenPattern, validateDidiCredential } from './connector.js';

export const ACCOUNT_PROVIDER_CREDENTIALS_TABLE = 'account_provider_credentials';
const provider = 'didi';
const salt = 'eigos-account-provider-credentials-v1';
const ivLength = 12;
const tagLength = 16;

/** Registers `account_provider_credentials` for strict `owner = current_owner` PostgreSQL RLS. */
export function registerAccountCredentialsOwnerIsolation(): void {
  registerStrictPrivateTable(ACCOUNT_PROVIDER_CREDENTIALS_TABLE);
}

registerAccountCredentialsOwnerIsolation();

export interface DidiAccountCredentialStatus {
  configured: boolean;
  keyHint?: string;
  updatedAt?: string;
}

export interface StoredDidiCredential {
  token: string;
  keySha256: string;
  keyHint: string;
  updatedAt: string;
}

function isUndefinedTableError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === '42P01';
}

function deriveKey(secret: string, owner: string): Buffer {
  if (secret.length < 32) throw new Error('Account credential encryption requires a secret of at least 32 characters');
  return Buffer.from(hkdfSync('sha256', secret, salt, `${provider}:${owner}`, 32));
}

function aadFor(owner: string): Buffer {
  return Buffer.from(`eigos-account-provider-credential-v1:${provider}:${owner}`);
}

export function maskDidiToken(token: string): string {
  const trimmed = token.trim();
  const tail = trimmed.slice(-4);
  return `••••${tail}`;
}

export function sealAccountDidiToken(secret: string, owner: string, rawToken: string): { sealed: string; keySha256: string; keyHint: string } {
  const token = rawToken.trim();
  if (!didiTokenPattern.test(token)) throw new Error('Invalid DiDi MCP token format');
  const keySha256 = createHash('sha256').update(token).digest('hex');
  const key = deriveKey(secret, owner);
  const iv = randomBytes(ivLength);
  const plaintext = Buffer.from(token, 'utf8');
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: tagLength });
    cipher.setAAD(aadFor(owner));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const sealed = `v1.${iv.toString('base64url')}.${ciphertext.toString('base64url')}.${tag.toString('base64url')}`;
    return { sealed, keySha256, keyHint: maskDidiToken(token) };
  } finally {
    key.fill(0);
    plaintext.fill(0);
  }
}

export function unsealAccountDidiToken(secret: string, owner: string, sealed: string, expectedSha256: string): string | undefined {
  const parts = sealed.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return undefined;
  const key = deriveKey(secret, owner);
  let plaintext: Buffer | undefined;
  try {
    const iv = Buffer.from(parts[1]!, 'base64url');
    const ciphertext = Buffer.from(parts[2]!, 'base64url');
    const tag = Buffer.from(parts[3]!, 'base64url');
    if (iv.length !== ivLength || tag.length !== tagLength || ciphertext.length === 0) return undefined;
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: tagLength });
    decipher.setAAD(aadFor(owner));
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return validateDidiCredential(plaintext.toString('utf8'), expectedSha256);
  } catch {
    return undefined;
  } finally {
    key.fill(0);
    plaintext?.fill(0);
  }
}

export async function ensureAccountProviderCredentialsTable(db: Database, client?: Sql): Promise<void> {
  registerAccountCredentialsOwnerIsolation();
  await db.query(`
    CREATE TABLE IF NOT EXISTS ${db.schema}.account_provider_credentials (
      owner text NOT NULL REFERENCES ${db.schema}.accounts(owner) ON DELETE CASCADE,
      provider text NOT NULL,
      key_sha256 text NOT NULL,
      key_hint text NOT NULL,
      sealed_credential text NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (owner, provider)
    )
  `, [], client);
}

/**
 * Resolves the EIGOS personal DiDi credential store using dedicated `EIGOS_ACCOUNT_CREDENTIALS_SECRET`.
 * When `EIGOS_ACCOUNT_CREDENTIALS_SECRET` is configured, all new/updated keys are encrypted with it, while
 * `EIGOS_PORTAL_SECRET` (if set and distinct) is retained strictly as a read-only decrypt fallback for legacy rows.
 * When `EIGOS_ACCOUNT_CREDENTIALS_SECRET` is unset, falls back to `EIGOS_PORTAL_SECRET` with a startup warning.
 */
export function configuredDidiAccountCredentials(
  db: Database,
  options: { credentialsSecret?: string; portalSecret?: string },
  warn: (message: string) => void = console.warn,
): DidiAccountCredentials | undefined {
  const dedicated = options.credentialsSecret?.trim() || undefined;
  const portal = options.portalSecret?.trim() || undefined;
  if (dedicated) {
    if (dedicated.length < 32) {
      throw new Error('EIGOS_ACCOUNT_CREDENTIALS_SECRET must be at least 32 characters');
    }
    const fallbacks = portal && portal.length >= 32 && portal !== dedicated ? [portal] : [];
    return new DidiAccountCredentials(db, dedicated, fallbacks);
  }
  if (portal && portal.length >= 32) {
    warn('EIGOS account credentials: EIGOS_ACCOUNT_CREDENTIALS_SECRET is not set; falling back to EIGOS_PORTAL_SECRET. Configure a dedicated EIGOS_ACCOUNT_CREDENTIALS_SECRET (at least 32 characters).');
    return new DidiAccountCredentials(db, portal);
  }
  return undefined;
}

/** Per-owner AES-256-GCM encrypted storage for personal DiDi MCP keys bound via /account. */
export class DidiAccountCredentials {
  private readonly fallbackSecrets: readonly string[];

  constructor(private readonly db: Database, private readonly secret: string, fallbackSecrets: readonly string[] = []) {
    if (secret.length < 32) throw new Error('Account credential encryption requires a secret of at least 32 characters');
    const uniqueFallbacks: string[] = [];
    for (const fallback of fallbackSecrets) {
      if (fallback.length < 32) throw new Error('Account credential fallback encryption secret must be at least 32 characters');
      if (fallback !== secret && !uniqueFallbacks.includes(fallback)) uniqueFallbacks.push(fallback);
    }
    this.fallbackSecrets = uniqueFallbacks;
  }

  async save(owner: string, rawToken: string): Promise<{ keySha256: string; keyHint: string; updatedAt: string }> {
    const { sealed, keySha256, keyHint } = sealAccountDidiToken(this.secret, owner, rawToken);
    const result = await this.db.query<{ updated_at: Date }>(`
      INSERT INTO ${this.db.schema}.account_provider_credentials (owner, provider, key_sha256, key_hint, sealed_credential, updated_at)
      VALUES ($1, $2, $3, $4, $5, now())
      ON CONFLICT (owner, provider) DO UPDATE
        SET key_sha256 = EXCLUDED.key_sha256,
            key_hint = EXCLUDED.key_hint,
            sealed_credential = EXCLUDED.sealed_credential,
            updated_at = now()
      RETURNING updated_at
    `, [owner, provider, keySha256, keyHint, sealed]);
    return { keySha256, keyHint, updatedAt: result.rows[0]!.updated_at.toISOString() };
  }

  async status(owner: string): Promise<DidiAccountCredentialStatus> {
    try {
      const { rows: [row] } = await this.db.query<{ key_hint: string; updated_at: Date }>(`
        SELECT key_hint, updated_at FROM ${this.db.schema}.account_provider_credentials
        WHERE owner = $1 AND provider = $2
      `, [owner, provider]);
      if (!row) return { configured: false };
      return { configured: true, keyHint: row.key_hint, updatedAt: row.updated_at.toISOString() };
    } catch (error) {
      if (isUndefinedTableError(error)) return { configured: false };
      throw error;
    }
  }

  async read(owner: string): Promise<StoredDidiCredential | undefined> {
    try {
      const { rows: [row] } = await this.db.query<{ key_sha256: string; key_hint: string; sealed_credential: string; updated_at: Date }>(`
        SELECT key_sha256, key_hint, sealed_credential, updated_at
        FROM ${this.db.schema}.account_provider_credentials
        WHERE owner = $1 AND provider = $2
      `, [owner, provider]);
      if (!row) return undefined;
      let token = unsealAccountDidiToken(this.secret, owner, row.sealed_credential, row.key_sha256);
      if (!token) {
        for (const fallbackSecret of this.fallbackSecrets) {
          token = unsealAccountDidiToken(fallbackSecret, owner, row.sealed_credential, row.key_sha256);
          if (token) break;
        }
      }
      if (!token) return undefined;
      return { token, keySha256: row.key_sha256, keyHint: row.key_hint, updatedAt: row.updated_at.toISOString() };
    } catch (error) {
      if (isUndefinedTableError(error)) return undefined;
      throw error;
    }
  }

  async remove(owner: string): Promise<void> {
    try {
      await this.db.query(`
        DELETE FROM ${this.db.schema}.account_provider_credentials
        WHERE owner = $1 AND provider = $2
      `, [owner, provider]);
    } catch (error) {
      if (!isUndefinedTableError(error)) throw error;
    }
  }
}
