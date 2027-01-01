import type { IdentityProvider } from './provider-id-token.ts';
import type { OAuthTransaction } from './oauth-transaction.ts';

export function buildProviderAuthorizationUrl(input: {
  readonly provider: IdentityProvider;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly transaction: OAuthTransaction;
}): string {
  if (!input.clientId.trim() || !input.redirectUri.startsWith('https://') &&
      !input.redirectUri.startsWith('http://localhost:')) {
    throw new TypeError('OAuth client ID and secure callback URL are required.');
  }
  const url = new URL(input.provider === 'GOOGLE'
    ? 'https://accounts.google.com/o/oauth2/v2/auth'
    : 'https://appleid.apple.com/auth/authorize');
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('state', input.transaction.state);
  url.searchParams.set('nonce', input.transaction.nonce);
  if (input.provider === 'GOOGLE') {
    url.searchParams.set('scope', 'openid email');
    url.searchParams.set('code_challenge', input.transaction.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
  } else {
    // Apple requires form_post whenever scopes are requested; its web REST flow does not document PKCE.
    url.searchParams.set('scope', 'name email');
    url.searchParams.set('response_mode', 'form_post');
  }
  return url.toString();
}
