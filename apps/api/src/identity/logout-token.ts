import { createPublicKey, verify, type JsonWebKey } from "node:crypto";
import type { LogoutRequest } from "@workeasy/auth";

/** OpenID Connect Back-Channel Logout 1.0 event key. */
export const BACKCHANNEL_LOGOUT_EVENT = "http://schemas.openid.net/event/backchannel-logout";

const ALGORITHMS = { RS256: "sha256", ES256: "sha256" } as const;
type Algorithm = keyof typeof ALGORITHMS;
const CLOCK_SKEW_S = 30;
/** A logout token is acted on at once; one older than this is refused. */
const MAX_AGE_S = 300;

export type Jwk = JsonWebKey & { kid?: string; alg?: string; use?: string };

export interface LogoutTokenOptions {
  issuer: string;
  clientId: string;
  /** Returns the provider's signing keys; `refresh` asks for a fresh copy (unknown `kid`). */
  getKeys: (refresh: boolean) => Promise<Jwk[]>;
  now?: number;
}

function decodePart(part: string | undefined): Record<string, unknown> {
  if (!part) throw new Error("malformed logout token");
  const value: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("malformed logout token");
  return value as Record<string, unknown>;
}

/**
 * Verifies a back-channel logout token offline: signature (RS256/ES256 from the
 * provider's key set, by `kid`), `typ`, `iss`, `aud`, `iat`/`exp`, `jti`,
 * `events`, a `sub`, and no `nonce`. Throws on anything else.
 */
export async function verifyLogoutToken(token: string, options: LogoutTokenOptions): Promise<LogoutRequest> {
  if (token.length > 8192) throw new Error("logout token too large");
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("malformed logout token");
  const [h, p, s] = parts as [string, string, string];
  const header = decodePart(h);
  const alg = header.alg;
  if (alg !== "RS256" && alg !== "ES256") throw new Error("unsupported logout token algorithm");
  if (header.typ !== "logout+jwt") throw new Error("wrong logout token type");
  const kid = typeof header.kid === "string" ? header.kid : undefined;

  const pick = (keys: Jwk[]) =>
    keys.find((k) => (kid === undefined || k.kid === kid) && (k.use === undefined || k.use === "sig") && (k.alg === undefined || k.alg === alg));
  let jwk = pick(await options.getKeys(false));
  if (!jwk) jwk = pick(await options.getKeys(true));
  if (!jwk) throw new Error("no key for logout token");

  const ok = verify(
    ALGORITHMS[alg as Algorithm],
    Buffer.from(`${h}.${p}`, "ascii"),
    { key: createPublicKey({ key: jwk, format: "jwk" }), ...(alg === "ES256" ? { dsaEncoding: "ieee-p1363" as const } : {}) },
    Buffer.from(s, "base64url"),
  );
  if (!ok) throw new Error("bad logout token signature");

  const claims = decodePart(p);
  const now = Math.floor((options.now ?? Date.now()) / 1000);
  if (claims.iss !== options.issuer) throw new Error("wrong logout token issuer");
  const aud = claims.aud;
  if (!(aud === options.clientId || (Array.isArray(aud) && aud.includes(options.clientId)))) throw new Error("wrong logout token audience");
  if (typeof claims.iat !== "number" || claims.iat > now + CLOCK_SKEW_S || claims.iat < now - MAX_AGE_S) throw new Error("stale logout token");
  if (claims.exp !== undefined && (typeof claims.exp !== "number" || claims.exp < now - CLOCK_SKEW_S)) throw new Error("expired logout token");
  if (typeof claims.jti !== "string" || claims.jti.length === 0) throw new Error("logout token without jti");
  if ("nonce" in claims) throw new Error("logout token must not carry a nonce");
  const events = claims.events;
  if (!events || typeof events !== "object" || !(BACKCHANNEL_LOGOUT_EVENT in events)) throw new Error("not a logout event");
  if (typeof claims.sub !== "string" || claims.sub.length === 0) throw new Error("logout token without sub");
  return { issuer: options.issuer, subject: claims.sub };
}
