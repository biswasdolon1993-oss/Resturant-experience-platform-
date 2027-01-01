import { verifyProviderIdToken } from './provider-id-token.ts';
import type { IdentityProvider, VerifiedProviderIdentity } from './provider-id-token.ts';

export interface OAuthProviderVerifier {
  verify(input: {
    readonly provider: IdentityProvider;
    readonly idToken: string;
    readonly clientId: string;
    readonly expectedNonce: string;
  }): Promise<VerifiedProviderIdentity>;
}

/** Production adapter: native Node crypto verifies signatures against provider JWKS. */
export class NativeJwksOAuthProviderVerifier implements OAuthProviderVerifier {
  async verify(input: {
    readonly provider: IdentityProvider;
    readonly idToken: string;
    readonly clientId: string;
    readonly expectedNonce: string;
  }): Promise<VerifiedProviderIdentity> {
    return verifyProviderIdToken(input);
  }
}
