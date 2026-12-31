import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export interface OAuthTransaction {
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly expiresAt: number;
  readonly linkAccountId?: string;
  readonly provider?: 'GOOGLE' | 'APPLE';
}

export interface VerifiedOAuthTransaction {
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly linkAccountId?: string;
  readonly provider?: 'GOOGLE' | 'APPLE';
}

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const MAX_AGE_MS = 10 * 60 * 1000;

function mac(value: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(value, 'utf8').digest();
}

function validSecret(secret: unknown): secret is string {
  return typeof secret === 'string' && Buffer.byteLength(secret, 'utf8') >= 32;
}

/** Rejects alternate Base64URL spellings that decode to the same bytes. */
function decodeCanonicalBase64Url(value: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const decoded = Buffer.from(value, 'base64url');
  return decoded.length > 0 && decoded.toString('base64url') === value ? decoded : null;
}

/** Creates one short-lived OIDC transaction; Google additionally uses its PKCE verifier. */
export function createOAuthTransaction(now = Date.now(), linkAccountId?: string, provider?: 'GOOGLE' | 'APPLE'): OAuthTransaction {
  if (!Number.isSafeInteger(now) || now < 0) throw new TypeError('Invalid OAuth clock.');
  const state = randomBytes(32).toString('base64url');
  const nonce = randomBytes(32).toString('base64url');
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  if (linkAccountId !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(linkAccountId)) throw new TypeError('Invalid OAuth link account.');
  if (provider !== undefined && provider !== 'GOOGLE' && provider !== 'APPLE') throw new TypeError('Invalid OAuth provider.');
  return Object.freeze({ state, nonce, codeVerifier, codeChallenge, expiresAt: now + MAX_AGE_MS, ...(linkAccountId ? { linkAccountId } : {}), ...(provider ? { provider } : {}) });
}

/** Signs the transaction for an HttpOnly, Secure, SameSite=Lax browser cookie. */
export function sealOAuthTransaction(transaction: OAuthTransaction, secret: string): string {
  if (!validSecret(secret)) throw new TypeError('OAuth state secret must contain at least 32 bytes.');
  if (!transaction || !TOKEN.test(transaction.state) || !TOKEN.test(transaction.nonce) ||
      !TOKEN.test(transaction.codeVerifier) || !TOKEN.test(transaction.codeChallenge) ||
      !Number.isSafeInteger(transaction.expiresAt) || transaction.expiresAt <= 0 ||
      (transaction.linkAccountId !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(transaction.linkAccountId)) ||
      (transaction.provider !== undefined && transaction.provider !== 'GOOGLE' && transaction.provider !== 'APPLE')) {
    throw new TypeError('Invalid OAuth transaction.');
  }
  const payload = Buffer.from(JSON.stringify({
    state: transaction.state,
    nonce: transaction.nonce,
    codeVerifier: transaction.codeVerifier,
    codeChallenge: transaction.codeChallenge,
    expiresAt: transaction.expiresAt,
    ...(transaction.linkAccountId ? { linkAccountId: transaction.linkAccountId } : {}),
    ...(transaction.provider ? { provider: transaction.provider } : {}),
  })).toString('base64url');
  return payload + '.' + mac(payload, secret).toString('base64url');
}

/** Verifies cookie integrity, state equality, expiry and PKCE binding before token exchange. */
export function openOAuthTransaction(
  sealed: unknown,
  returnedState: unknown,
  secret: string,
  now = Date.now(),
): VerifiedOAuthTransaction | null {
  if (!validSecret(secret) || typeof sealed !== 'string' || typeof returnedState !== 'string' ||
      !TOKEN.test(returnedState) || !Number.isSafeInteger(now) || now < 0) return null;
  const parts = sealed.split('.');
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]{43}$/.test(parts[1] ?? '')) return null;
  const payloadBytes = decodeCanonicalBase64Url(parts[0] ?? '');
  const supplied = decodeCanonicalBase64Url(parts[1] ?? '');
  if (!payloadBytes || !supplied) return null;

  const expected = mac(parts[0]!, secret);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
  try {
    const raw = JSON.parse(payloadBytes.toString('utf8')) as Record<string, unknown>;
    if (raw.state !== returnedState || typeof raw.nonce !== 'string' || !TOKEN.test(raw.nonce) ||
        typeof raw.codeVerifier !== 'string' || !TOKEN.test(raw.codeVerifier) ||
        typeof raw.codeChallenge !== 'string' || !TOKEN.test(raw.codeChallenge) ||
        !Number.isSafeInteger(raw.expiresAt) || (raw.expiresAt as number) <= now ||
        (raw.expiresAt as number) > now + MAX_AGE_MS + 30_000) return null;
    const calculated = createHash('sha256').update(raw.codeVerifier, 'ascii').digest('base64url');
    if (calculated !== raw.codeChallenge) return null;
    if (raw.linkAccountId !== undefined && (typeof raw.linkAccountId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(raw.linkAccountId))) return null;
    if (raw.provider !== undefined && raw.provider !== 'GOOGLE' && raw.provider !== 'APPLE') return null;
    return Object.freeze({ nonce: raw.nonce, codeVerifier: raw.codeVerifier, ...(typeof raw.linkAccountId === 'string' ? { linkAccountId: raw.linkAccountId } : {}), ...(raw.provider === 'GOOGLE' || raw.provider === 'APPLE' ? { provider: raw.provider } : {}) });
  } catch {
    return null;
  }
}
