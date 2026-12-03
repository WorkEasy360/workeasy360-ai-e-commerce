import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BACKCHANNEL_LOGOUT_EVENT, verifyLogoutToken, type Jwk } from "./logout-token.js";

const issuer = "https://accounts.example.test";
const clientId = "client-1";
const now = 1_800_000_000_000;
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwk: Jwk = { ...(publicKey.export({ format: "jwk" }) as Jwk), kid: "k1", alg: "ES256", use: "sig" };
const getKeys = () => Promise.resolve([jwk]);

function token(claims: Record<string, unknown>, header: Record<string, unknown> = {}): string {
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const input = `${enc({ alg: "ES256", kid: "k1", typ: "logout+jwt", ...header })}.${enc(claims)}`;
  return `${input}.${sign("sha256", Buffer.from(input), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

const valid = {
  iss: issuer,
  aud: clientId,
  sub: "user-1",
  iat: now / 1000,
  exp: now / 1000 + 120,
  jti: "j1",
  events: { [BACKCHANNEL_LOGOUT_EVENT]: {} },
};
const opts = { issuer, clientId, getKeys, now };

describe("back-channel logout token", () => {
  it("accepts a valid token", async () => {
    await expect(verifyLogoutToken(token(valid), opts)).resolves.toEqual({ issuer, subject: "user-1" });
  });

  it.each([
    ["another issuer", { ...valid, iss: "https://evil.test" }, "wrong logout token issuer"],
    ["another audience", { ...valid, aud: "other" }, "wrong logout token audience"],
    ["no logout event", { ...valid, events: {} }, "not a logout event"],
    ["a nonce", { ...valid, nonce: "n" }, "logout token must not carry a nonce"],
    ["no sub", { ...valid, sub: undefined }, "logout token without sub"],
    ["no jti", { ...valid, jti: undefined }, "logout token without jti"],
    ["an old iat", { ...valid, iat: now / 1000 - 3600 }, "stale logout token"],
  ])("refuses a token with %s", async (_name, claims, message) => {
    await expect(verifyLogoutToken(token(claims), opts)).rejects.toThrow(message);
  });

  it("refuses a wrong typ and a tampered signature", async () => {
    await expect(verifyLogoutToken(token(valid, { typ: "JWT" }), opts)).rejects.toThrow("wrong logout token type");
    const t = token(valid);
    await expect(verifyLogoutToken(`${t.slice(0, -4)}AAAA`, opts)).rejects.toThrow("bad logout token signature");
  });
});
