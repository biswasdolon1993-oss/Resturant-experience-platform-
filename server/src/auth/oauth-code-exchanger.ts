import { exchangeProviderAuthorizationCode } from './provider-token-exchange.ts';
import type { ProviderTokenExchangeConfig, ProviderTokenExchangeResult } from './provider-token-exchange.ts';
import type { IdentityProvider } from './provider-id-token.ts';

export interface OAuthAuthorizationCodeExchanger {
  exchange(input: {
    readonly provider: IdentityProvider;
    readonly code: string;
    readonly redirectUri: string;
    readonly codeVerifier?: string;
    readonly config: ProviderTokenExchangeConfig;
  }): Promise<ProviderTokenExchangeResult>;
}

/** Production adapter for server-to-server authorization-code exchanges. */
export class NativeOAuthAuthorizationCodeExchanger implements OAuthAuthorizationCodeExchanger {
  exchange(input: {
    readonly provider: IdentityProvider;
    readonly code: string;
    readonly redirectUri: string;
    readonly codeVerifier?: string;
    readonly config: ProviderTokenExchangeConfig;
  }): Promise<ProviderTokenExchangeResult> {
    return exchangeProviderAuthorizationCode(input);
  }
}
