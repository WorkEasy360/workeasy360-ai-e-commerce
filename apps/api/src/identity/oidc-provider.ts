import { createPrivateKey, webcrypto } from "node:crypto";
import type { IdentityProvider, VerifiedIdentity } from "@workeasy/auth";
import * as oidc from "openid-client";
import { verifyLogoutToken, type Jwk } from "./logout-token.js";

/** How the client authenticates at the token endpoint: a shared secret, or a private key (`private_key_jwt`). */
export type OidcClientCredential =
  | { kind: "secret"; clientSecret: string }
  | { kind: "private_key_jwt"; privateKeyPem: string; keyId: string };

export interface OidcProviderOptions {
  issuerUrl: string;
  clientId: string;
  credential: OidcClientCredential;
  redirectUri: string;
  /** Space-separated scopes. WorkEasy360 Accounts: "openid email profile organization". */
  scopes?: string;
  /**
   * WorkEasy360 catalog code. When set, the ID token must carry this
   * `product_code` and an `organization_id` (the WorkEasy360 product contract).
   */
  productCode?: string;
  /** Allow plain-HTTP issuers; only for the local development provider. */
  allowInsecureRequests: boolean;
}

/** WorkEasy360 organization ids are UUIDs; anything else is not forwarded to the provider. */
export const ORGANIZATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function clientAuth(credential: OidcClientCredential): Promise<oidc.ClientAuth> {
  if (credential.kind === "secret") return oidc.ClientSecretBasic(credential.clientSecret);
  const keyObject = createPrivateKey(credential.privateKeyPem);
  const der = keyObject.export({ type: "pkcs8", format: "der" });
  const algorithm =
    keyObject.asymmetricKeyType === "rsa"
      ? { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }
      : keyObject.asymmetricKeyType === "ec" && keyObject.asymmetricKeyDetails?.namedCurve === "prime256v1"
        ? { name: "ECDSA", namedCurve: "P-256" }
        : undefined;
  if (!algorithm) throw new Error("The OIDC private key must be RSA or EC P-256.");
  const key = await webcrypto.subtle.importKey("pkcs8", der, algorithm, false, ["sign"]);
  return oidc.PrivateKeyJwt({ key, kid: credential.keyId } as Parameters<typeof oidc.PrivateKeyJwt>[0]);
}

/**
 * OIDC authorization-code flow with PKCE, state and nonce.
 * openid-client validates issuer, audience, signature, expiry and nonce of the
 * ID token during the code exchange.
 */
export function createOidcIdentityProvider(options: OidcProviderOptions): IdentityProvider {
  let configuration: Promise<oidc.Configuration> | undefined;

  function getConfiguration(): Promise<oidc.Configuration> {
    configuration ??= Promise.resolve()
      .then(async () => oidc.discovery(
        new URL(options.issuerUrl),
        options.clientId,
        { redirect_uris: [options.redirectUri], response_types: ["code"] },
        await clientAuth(options.credential),
        options.allowInsecureRequests ? { execute: [oidc.allowInsecureRequests] } : undefined,
      ))
      .catch((err: unknown) => {
        // Retry discovery on the next sign-in instead of caching the failure.
        configuration = undefined;
        throw err;
      });
    return configuration;
  }

  let lastFailure = 0;

  // The provider's signing keys, for back-channel logout tokens (ID tokens are checked by openid-client).
  let keys: Jwk[] = [];
  let keysFetchedAt = 0;
  async function getKeys(refresh: boolean): Promise<Jwk[]> {
    if (keys.length > 0 && !refresh) return keys;
    if (refresh && Date.now() - keysFetchedAt < 30_000) return keys;
    const jwksUri = (await getConfiguration()).serverMetadata().jwks_uri;
    if (!jwksUri) throw new Error("The identity provider publishes no key set.");
    keysFetchedAt = Date.now();
    const response = await fetch(jwksUri, { signal: AbortSignal.timeout(5000), redirect: "error" });
    if (!response.ok) throw new Error(`Key set request failed: ${response.status}`);
    const body = (await response.json()) as { keys?: unknown };
    keys = Array.isArray(body.keys) ? (body.keys as Jwk[]) : [];
    return keys;
  }

  return {
    async isAvailable() {
      // Discovery is cached once it succeeds; after a failure, retry at most once a minute.
      if (configuration === undefined && Date.now() - lastFailure < 60_000) return false;
      try {
        await getConfiguration();
        return true;
      } catch {
        lastFailure = Date.now();
        return false;
      }
    },

    async beginLogin(login) {
      const config = await getConfiguration();
      const codeVerifier = oidc.randomPKCECodeVerifier();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const authorizationUrl = oidc.buildAuthorizationUrl(config, {
        redirect_uri: options.redirectUri,
        scope: options.scopes ?? "openid profile email",
        ...(login?.organization && ORGANIZATION_ID.test(login.organization) ? { organization: login.organization } : {}),
        code_challenge: await oidc.calculatePKCECodeChallenge(codeVerifier),
        code_challenge_method: "S256",
        state,
        nonce,
      });
      return { authorizationUrl, transaction: { codeVerifier, state, nonce, createdAt: Date.now() } };
    },

    async completeLogin(callbackUrl, transaction): Promise<VerifiedIdentity> {
      const config = await getConfiguration();
      const tokens = await oidc.authorizationCodeGrant(config, callbackUrl, {
        pkceCodeVerifier: transaction.codeVerifier,
        expectedState: transaction.state,
        expectedNonce: transaction.nonce,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
      if (!claims) throw new Error("The identity provider returned no ID token.");
      let organizationId: string | undefined;
      if (options.productCode !== undefined) {
        if (claims.product_code !== options.productCode) throw new Error("The ID token is for another product.");
        if (typeof claims.organization_id !== "string" || !ORGANIZATION_ID.test(claims.organization_id)) {
          throw new Error("The ID token names no organization.");
        }
        organizationId = claims.organization_id;
      }
      // Providers with email sign-up (e.g. Amazon Cognito) often have no name; show the address instead.
      const name = typeof claims.name === "string" ? claims.name : typeof claims.email === "string" ? claims.email.slice(0, 200) : undefined;
      return {
        issuer: claims.iss,
        subject: claims.sub,
        ...(name ? { displayName: name } : {}),
        ...(organizationId ? { organizationId } : {}),
      };
    },

    async verifyLogoutToken(token) {
      const issuer = (await getConfiguration()).serverMetadata().issuer;
      return verifyLogoutToken(token, { issuer, clientId: options.clientId, getKeys });
    },
  };
}
