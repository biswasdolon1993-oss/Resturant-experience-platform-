import { createPublicKey, verify as verifySignature } from 'node:crypto';

export type IdentityProvider = 'GOOGLE' | 'APPLE';
export interface VerifiedProviderIdentity {
  readonly provider: IdentityProvider;
  readonly subject: string;
  readonly email: string | null;
  readonly emailVerified: boolean;
}
interface ProviderJwk { readonly kty: string; readonly kid?: string; readonly use?: string; readonly alg?: string; readonly n?: string; readonly e?: string; readonly [key: string]: unknown }
interface JwkSet { readonly keys: readonly ProviderJwk[] }
interface JwtHeader { readonly alg?: unknown; readonly kid?: unknown; readonly typ?: unknown }
interface JwtClaims {
  readonly iss?: unknown; readonly aud?: unknown; readonly exp?: unknown;
  readonly iat?: unknown; readonly nbf?: unknown; readonly sub?: unknown; readonly nonce?: unknown; readonly azp?: unknown;
  readonly email?: unknown; readonly email_verified?: unknown;
}
type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const CONFIG = {
  GOOGLE: { issuer: 'https://accounts.google.com', jwks: 'https://www.googleapis.com/oauth2/v3/certs', algorithm: 'RS256' },
  APPLE: { issuer: 'https://appleid.apple.com', jwks: 'https://appleid.apple.com/auth/keys', algorithm: 'RS256' },
} as const;
const MAX_TOKEN_AGE_SECONDS = 10 * 60;
const MAX_FUTURE_SKEW_SECONDS = 60;
const cache = new Map<IdentityProvider, { keys: readonly ProviderJwk[]; expiresAt: number }>();

function decodePart(value: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid token payload.');
  return parsed as Record<string, unknown>;
}

function audienceMatches(aud: unknown, azp: unknown, clientId: string): boolean {
  if (typeof aud === 'string') return aud === clientId && (azp === undefined || azp === clientId);
  if (!Array.isArray(aud) || aud.length === 0 || !aud.every(value => typeof value === 'string') || !aud.includes(clientId)) return false;
  return aud.length === 1 ? azp === undefined || azp === clientId : azp === clientId;
}

async function getKeys(provider: IdentityProvider, fetcher: FetchLike, now: number, forceRefresh = false): Promise<readonly ProviderJwk[]> {
  const existing = cache.get(provider);
  if (!forceRefresh && existing && existing.expiresAt > now) return existing.keys;
  const response = await fetcher(CONFIG[provider].jwks, { method: 'GET', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error('Provider signing keys are unavailable.');
  const body = await response.text();
  if (body.length > 65_536) throw new Error('Provider signing keys are too large.');
  const payload: unknown = JSON.parse(body);
  if (!payload || typeof payload !== 'object' || !Array.isArray((payload as JwkSet).keys)) {
    throw new Error('Provider signing keys are invalid.');
  }
  const keys = (payload as JwkSet).keys;
  if (keys.length === 0 || keys.length > 20) throw new Error('Provider signing keys are invalid.');
  cache.set(provider, { keys, expiresAt: now + 5 * 60 * 1000 });
  return keys;
}

/** Verifies provider-signed OIDC ID tokens against pinned issuers and live JWKS. */
export async function verifyProviderIdToken(input: {
  readonly provider: IdentityProvider;
  readonly idToken: string;
  readonly clientId: string;
  readonly expectedNonce: string;
  readonly now?: number;
  readonly fetcher?: FetchLike;
}): Promise<VerifiedProviderIdentity> {
  const nowMs = input.now ?? Date.now();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 ||
      !input.clientId || typeof input.expectedNonce !== 'string' || !input.expectedNonce) {
    throw new TypeError('Invalid provider token verification input.');
  }
  if (typeof input.idToken !== 'string' || input.idToken.length > 16_384) throw new Error('Provider identity token is invalid.');
  const parts = input.idToken.split('.');
  if (parts.length !== 3 || parts.some(part => !part)) throw new Error('Provider identity token is invalid.');
  const header = decodePart(parts[0]!) as JwtHeader;
  const claims = decodePart(parts[1]!) as JwtClaims;
  const config = CONFIG[input.provider];
  if (header.alg !== config.algorithm || typeof header.kid !== 'string' || header.kid.length > 256 ||
      (header.typ !== undefined && header.typ !== 'JWT')) throw new Error('Provider token algorithm is not accepted.');

  const fetcher = input.fetcher ?? fetch;
  const keys = await getKeys(input.provider, fetcher, nowMs);
  let jwk = keys.find(key => key.kid === header.kid && key.kty === 'RSA' &&
    (key.alg === undefined || key.alg === config.algorithm) && (key.use === undefined || key.use === 'sig'));
  if (!jwk) {
    cache.delete(input.provider);
    const refreshed = await getKeys(input.provider, fetcher, nowMs, true);
    jwk = refreshed.find(key => key.kid === header.kid && key.kty === 'RSA' &&
      (key.alg === undefined || key.alg === config.algorithm) && (key.use === undefined || key.use === 'sig'));
    if (!jwk) throw new Error('Provider signing key was not found.');
  }
  const signingInput = Buffer.from(parts[0] + '.' + parts[1], 'ascii');
  const signature = Buffer.from(parts[2]!, 'base64url');
  const publicKey = createPublicKey({ key: jwk as never, format: 'jwk' });
  const validSignature = verifySignature('RSA-SHA256', signingInput, publicKey, signature);
  if (!validSignature) throw new Error('Provider identity token signature is invalid.');

  const nowSeconds = Math.floor(nowMs / 1000);
  if (!(claims.iss === config.issuer || input.provider === 'GOOGLE' && claims.iss === 'accounts.google.com') || !audienceMatches(claims.aud, claims.azp, input.clientId) ||
      typeof claims.sub !== 'string' || claims.sub.trim().length < 1 || claims.sub.length > 255 ||
      (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || (claims.nbf as number) > nowSeconds + MAX_FUTURE_SKEW_SECONDS)) ||
      claims.nonce !== input.expectedNonce ||
      !Number.isSafeInteger(claims.exp) || (claims.exp as number) <= nowSeconds ||
      !Number.isSafeInteger(claims.iat) || (claims.iat as number) > nowSeconds + MAX_FUTURE_SKEW_SECONDS ||
      nowSeconds - (claims.iat as number) > MAX_TOKEN_AGE_SECONDS) {
    throw new Error('Provider identity token claims are invalid.');
  }
  const normalizedEmail = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
  const email = normalizedEmail.length >= 3 && normalizedEmail.length <= 254 && normalizedEmail.includes('@')
    ? normalizedEmail : null;
  const emailVerified = claims.email_verified === true || claims.email_verified === 'true';
  return Object.freeze({
    provider: input.provider,
    subject: claims.sub,
    email,
    emailVerified,
  });
}
