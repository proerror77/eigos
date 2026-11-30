import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import type { Database, Sql } from '../../runtime/database.js';
import { didiTokenPattern, validateDidiCredential } from './connector.js';

const provider = 'didi';
const salt = 'eigos-account-provider-credentials-v1';
const ivLength = 12;
const tagLength = 16;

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

/** Per-owner AES-256-GCM encrypted storage for personal DiDi MCP keys bound via /account. */
export class DidiAccountCredentials {
  constructor(private readonly db: Database, private readonly secret: string) {
    if (secret.length < 32) throw new Error('Account credential encryption requires a secret of at least 32 characters');
  }

  async save(owner: string, rawToken: string): Promise<{ keySha256: string; keyHint: string; updatedAt: string }> {
    const { sealed, keySha256, keyHint } = sealAccountDidiToken(this.secret, owner, rawToken);
    const run = () => this.db.query<{ updated_at: Date }>(`
      INSERT INTO ${this.db.schema}.account_provider_credentials (owner, provider, key_sha256, key_hint, sealed_credential, updated_at)
      VALUES ($1, $2, $3, $4, $5, now())
      ON CONFLICT (owner, provider) DO UPDATE
        SET key_sha256 = EXCLUDED.key_sha256,
            key_hint = EXCLUDED.key_hint,
            sealed_credential = EXCLUDED.sealed_credential,
            updated_at = now()
      RETURNING updated_at
    `, [owner, provider, keySha256, keyHint, sealed]);
    let result;
    try { result = await run(); }
    catch (error) {
      if (!isUndefinedTableError(error)) throw error;
      await ensureAccountProviderCredentialsTable(this.db);
      result = await run();
    }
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
      const token = unsealAccountDidiToken(this.secret, owner, row.sealed_credential, row.key_sha256);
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
