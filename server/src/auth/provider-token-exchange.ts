import { createSign } from 'node:crypto';
import type { IdentityProvider } from './provider-id-token.ts';

function b64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

function appleClientSecret(input: {
  readonly teamId: string;
  readonly clientId: string;
  readonly keyId: string;
  readonly privateKey: string;
  readonly now: number;
}): string {
  const issuedAt = Math.floor(input.now / 1000);
  const header = b64url(JSON.stringify({ alg: 'ES256', kid: input.keyId, typ: 'JWT' }));
  const payload = b64url(JSON.stringify({
    iss: input.teamId,
    iat: issuedAt,
    exp: issuedAt + 5 * 60,
    aud: 'https://appleid.apple.com',
    sub: input.clientId,
  }));
  const signingInput = header + '.' + payload;
  const signer = createSign('SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign({ key: input.privateKey.replace(/\\n/g, '\n'), dsaEncoding: 'ieee-p1363' });
  return signingInput + '.' + signature.toString('base64url');
}

export interface ProviderTokenExchangeConfig {
  readonly googleClientId?: string;
  readonly googleClientSecret?: string;
  readonly appleClientId?: string;
  readonly appleTeamId?: string;
  readonly appleKeyId?: string;
  readonly applePrivateKey?: string;
  readonly fetcher?: typeof fetch;
}

export interface ProviderTokenExchangeResult {
  readonly idToken: string;
}

function required(value: string | undefined, name: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(name + ' is not configured.');
  return value;
}

/** Exchanges a single-use authorization code server-side; access and refresh tokens are discarded. */
export async function exchangeProviderAuthorizationCode(input: {
  readonly provider: IdentityProvider;
  readonly code: string;
  readonly redirectUri: string;
  readonly codeVerifier?: string;
  readonly config: ProviderTokenExchangeConfig;
  readonly now?: number;
}): Promise<ProviderTokenExchangeResult> {
  if (typeof input.code !== 'string' || input.code.length < 1 || input.code.length > 4096 ||
      typeof input.redirectUri !== 'string' || !input.redirectUri.startsWith('https://') && !input.redirectUri.startsWith('http://localhost:') ||
      (input.provider === 'GOOGLE' && (typeof input.codeVerifier !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.codeVerifier)))) {
    throw new Error('Invalid provider authorization response.');
  }
  const now = input.now ?? Date.now();
  const clientId = input.provider === 'GOOGLE'
    ? required(input.config.googleClientId, 'Google OAuth client ID')
    : required(input.config.appleClientId, 'Apple Sign-In client ID');
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code: input.code,
    client_id: clientId,
    redirect_uri: input.redirectUri,
  });
  if (input.provider === 'GOOGLE') form.set('code_verifier', input.codeVerifier!);
  if (input.provider === 'GOOGLE') {
    form.set('client_secret', required(input.config.googleClientSecret, 'Google OAuth client secret'));
  } else {
    const secret = appleClientSecret({
      teamId: required(input.config.appleTeamId, 'Apple team ID'),
      clientId,
      keyId: required(input.config.appleKeyId, 'Apple key ID'),
      privateKey: required(input.config.applePrivateKey, 'Apple private key'),
      now,
    });
    form.set('client_secret', secret);
  }
  const endpoint = input.provider === 'GOOGLE'
    ? 'https://oauth2.googleapis.com/token'
    : 'https://appleid.apple.com/auth/token';
  const fetcher = input.config.fetcher ?? fetch;
  const response = await fetcher(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form,
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error('Provider authorization code could not be exchanged.');
  const body = await response.text();
  if (body.length > 65_536) throw new Error('Provider token response is too large.');
  const payload: unknown = JSON.parse(body);
  if (!payload || typeof payload !== 'object' || typeof (payload as { id_token?: unknown }).id_token !== 'string' ||
      (payload as { id_token: string }).id_token.length < 1 || (payload as { id_token: string }).id_token.length > 16_384) {
    throw new Error('Provider token response is invalid.');
  }
  return Object.freeze({ idToken: (payload as { id_token: string }).id_token });
}
