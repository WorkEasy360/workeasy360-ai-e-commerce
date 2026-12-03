/**
 * Identity-provider boundary. The application only ever sees a
 * verified issuer + subject pair; store membership is decided server-side
 * from our own records, never from email domain or unverified claims.
 */
export interface VerifiedIdentity {
  issuer: string;
  subject: string;
  displayName?: string;
  /** The WorkEasy360 organization the sign-in was made for, when the provider asserts one. */
  organizationId?: string;
}

/** A verified OpenID Connect Back-Channel Logout token: end every session of this identity. */
export interface LogoutRequest {
  issuer: string;
  subject: string;
}

/** Opaque per-login state (PKCE verifier, state, nonce) kept by the caller between redirects. */
export interface LoginTransaction {
  codeVerifier: string;
  state: string;
  nonce: string;
  createdAt: number;
}

export interface IdentityProvider {
  /** Builds the authorization redirect and the state that must survive until the callback. */
  beginLogin(options?: { organization?: string }): Promise<{ authorizationUrl: URL; transaction: LoginTransaction }>;
  /** Validates the callback (state, nonce, code exchange, ID token) and returns the verified identity. */
  completeLogin(callbackUrl: URL, transaction: LoginTransaction): Promise<VerifiedIdentity>;
  /** Whether sign-in can start now (the provider is reachable and configured); assumed true when absent. */
  isAvailable?(): Promise<boolean>;
  /** Verifies a back-channel logout token; absent when the provider does not send them. Throws when invalid. */
  verifyLogoutToken?(token: string): Promise<LogoutRequest>;
}
