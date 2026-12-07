import { randomBytes } from "node:crypto";
import express, { Router, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { identityRepo, workeasy360Repo, type Db } from "@workeasy/database";
import type { Logger } from "@workeasy/observability";
import { clearCookie, parseCookies, serializeCookie } from "../http/cookies.js";
import { requestIdOf, requestLog } from "../http/request-context.js";
import { Workeasy360Error } from "./client.js";
import { joinRole } from "./roles.js";
import type { Workeasy360Runtime } from "./runtime.js";

/** How long a sign-in may take between the redirect to WorkEasy360 and the callback. */
export const FLOW_TTL_SECONDS = 600;
/** A logout token is a compact JWS of well under 2 KB; anything much larger is not one. */
const MAX_LOGOUT_TOKEN_LENGTH = 16 * 1024;
const MAX_CODE_LENGTH = 2048;
/** Sign-ins this server starts per minute, at most. */
const MAX_STARTS_PER_MINUTE = 600;
/** Callbacks a minute: each one ends a started flow, so a few more than starts. */
const MAX_CALLBACKS_PER_MINUTE = 1200;
/** Back-channel logout tokens a minute: one per sign-in WorkEasy360 ends here. */
const MAX_LOGOUTS_PER_MINUTE = 1200;
/** One-login loop guard (integration guide §6b.2): no second automatic start within this time. */
export const AUTO_START_GUARD_SECONDS = 60;
/** ADR-074 §3: the platform's challenge is a URL-safe random string. */
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Admin pages someone may be sent back to after signing in: a store's pages. */
const STORE_PATH = /^\/s\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\/[A-Za-z0-9/_-]{0,300})?$/i;

/**
 * Why a WorkEasy360 sign-in did not complete, as the admin shows it
 * (`/?sso_error=<code>`). A fixed vocabulary: never a token, a code, a state
 * or a provider's description.
 */
export type SsoErrorCode =
  | "expired"
  | "unavailable"
  | "rate_limited"
  | "cancelled"
  | "refused"
  | "invalid_token"
  | "wrong_product"
  | "no_organization"
  | "email_unverified"
  | "wrong_organization"
  | "not_entitled"
  | "no_seat"
  | "membership_inactive"
  | "organization_inactive"
  | "integration_suspended"
  | "access_policy_denied"
  | "access_unverified"
  | "membership_revoked"
  | "no_store"
  | "identity_conflict";

/** The provider's OAuth error codes (OIDC contract §7) this product shows a specific message for. */
const PROVIDER_ERRORS: Record<string, SsoErrorCode> = {
  access_denied: "cancelled",
  invalid_grant: "expired",
  product_not_entitled: "not_entitled",
  // ADR-074 §1: the only refusals that may follow the chooser, each with its own page.
  product_no_seat: "no_seat",
  membership_inactive: "membership_inactive",
  organization_inactive: "organization_inactive",
  integration_suspended: "integration_suspended",
  access_policy_denied: "access_policy_denied",
  temporarily_unavailable: "unavailable",
  server_error: "unavailable",
};

/** Entitlement reasons (entitlement API §4) the admin has a page for. */
const DENIAL_REASONS = new Set(["not_entitled", "expired", "suspended", "read_only", "membership_inactive", "no_seat"]);

class SignInRefused extends Error {
  constructor(
    readonly code: SsoErrorCode,
    readonly detail: string,
    readonly reason?: string,
  ) {
    super(detail);
  }
}

function codeForError(err: unknown): SsoErrorCode {
  if (err instanceof SignInRefused) return err.code;
  if (err instanceof Workeasy360Error) {
    switch (err.code) {
      case "state_mismatch":
        return "expired";
      case "sign_in_refused":
        return PROVIDER_ERRORS[err.detail] ?? "refused";
      case "wrong_product":
      case "no_organization":
      case "email_unverified":
      case "invalid_token":
      case "rate_limited":
        return err.code;
      case "provider_refused":
        return "access_unverified";
      default:
        return "unavailable";
    }
  }
  return "unavailable";
}

/** The sign-out marker (integration guide §6b.2). auth.ts sets it on both sign-outs; a sign-in clears it. */
export function signedOutCookieName(secure: boolean): string {
  return secure ? "__Host-wec_signed_out" : "wec_signed_out";
}

/**
 * GET /.well-known/workeasy360-sso (ADR-074 §3, schema workeasy360-sso/1): what this deployment registered,
 * its public signing key, and with ?challenge= a proof that it holds the private one. Public keys only.
 */
export function workeasy360WellKnown(runtime: Workeasy360Runtime, adminOrigin: string, logger: Logger) {
  return async (req: express.Request, res: Response): Promise<void> => {
    res.set("Cache-Control", "no-store");
    const { client, settings } = runtime;
    const auth = (path: string) => new URL(`/auth/workeasy360${path}`, adminOrigin).toString();
    try {
      const raw = req.query.challenge;
      if (raw !== undefined && (typeof raw !== "string" || !CHALLENGE_PATTERN.test(raw))) {
        res.status(400).json({ error: "invalid_challenge" });
        return;
      }
      res.json({
        schema: "workeasy360-sso/1",
        connector: { name: "workeasy-commerce", version: "1.0.0" },
        product_code: settings.productCode,
        client_id: client.clientId,
        issuer: settings.issuer,
        token_endpoint_auth_method: "private_key_jwt",
        launch_url: auth("/start"),
        redirect_uris: [settings.redirectUri],
        post_logout_redirect_uris: [settings.postLogoutRedirectUri],
        backchannel_logout_uri: auth("/backchannel-logout"),
        jwks: { keys: [await client.publicJwk()] },
        ...(typeof raw === "string" ? { proof: await client.setupProof(raw) } : {}),
      });
    } catch (err) {
      logger.warn({ err }, "workeasy360 setup document unavailable");
      res.status(503).json({ error: "temporarily_unavailable" });
    }
  };
}

function describe(err: unknown): string {
  if (err instanceof SignInRefused || err instanceof Workeasy360Error) return err.detail || (err instanceof Workeasy360Error ? err.code : "");
  return err instanceof Error ? err.name : "unknown";
}

export interface Workeasy360RouterOptions {
  db: Db;
  logger: Logger;
  runtime: Workeasy360Runtime;
  adminOrigin: string;
  secure: boolean;
  sessionCookie: string;
  sessionTtlMs: number;
}

/**
 * "Continue with WorkEasy360" at /auth/workeasy360 on the admin origin:
 *
 * - `GET /start[?organization=<uuid>][&returnTo=/o/...]` keeps state, nonce
 *   and the PKCE verifier on the server (single use, 10 minutes), gives the
 *   browser a random flow id in an httpOnly cookie, and redirects to the
 *   provider - with the organization the launcher named, if any;
 * - `GET /callback` takes the flow first whatever happens next, compares the
 *   state, exchanges the code (private_key_jwt + PKCE), verifies the ID token,
 *   asks the entitlement endpoint, gives the person their place in the
 *   organization's stores, ends any session this browser already holds and
 *   opens a session bound to that one organization;
 * - `POST /backchannel-logout` is the OpenID Connect Back-Channel Logout
 *   receiver (server to server; the provider's signature is the authentication).
 *
 * Failures land on `/?sso_error=<code>`; details go to the log only.
 */
export function workeasy360Router(options: Workeasy360RouterOptions): Router {
  const { db, logger, runtime, adminOrigin, secure } = options;
  const { client, entitlements, settings } = runtime;
  const router = Router();
  // `__Host-`: only this exact host can have set it, so a sibling domain cannot plant a flow (login CSRF).
  const flowCookie = secure ? "__Host-wec_w360_flow" : "wec_w360_flow";
  const flowCookiePath = secure ? "/" : "/auth/workeasy360";
  // One-login (integration guide §6b.2): a sign-out marker that stops automatic starts until the next sign-in,
  // and a 60-second loop guard. Both host-only; the marker is a browser-session cookie.
  const markerCookie = signedOutCookieName(secure);
  const guardCookie = secure ? "__Host-wec_w360_auto" : "wec_w360_auto";
  // Ceilings per minute for this server. The API sits behind the admin's proxy, so a per-address limit would
  // count everyone as one address: each route has one shared budget instead. The start ceiling bounds the
  // stored flows; the callback and back-channel ceilings bound token exchanges and signature checks.
  const ceiling = (limit: number, refuse: (res: Response) => void) =>
    rateLimit({
      windowMs: 60_000,
      limit,
      keyGenerator: () => "all",
      standardHeaders: "draft-8",
      legacyHeaders: false,
      // One shared key, never an address: the proxy and IP checks do not apply.
      validate: false,
      handler: (_req, res) => refuse(res),
    });
  const signInCeiling = (limit: number, what: string) =>
    ceiling(limit, (res) => fail(res, "rate_limited", `too many sign-ins ${what} this minute`));

  function fail(res: Response, code: SsoErrorCode, detail: string, reason?: string): void {
    requestLog(res, logger).warn({ code, detail }, "workeasy360 sign-in failed");
    const target = new URL("/", adminOrigin);
    target.searchParams.set("sso_error", code);
    if (reason && DENIAL_REASONS.has(reason)) target.searchParams.set("reason", reason);
    res.redirect(303, target.toString());
  }

  function parseReturnTo(raw: unknown): string | undefined {
    return typeof raw === "string" && STORE_PATH.test(raw) ? raw : undefined;
  }

  /**
   * A page navigation with no session of ours (the admin's proxy sends it here): start a WorkEasy360
   * sign-in straight away when this deployment is SSO-only, unless the person signed out of this product in
   * this browser (marker) or an automatic start already ran in the last 60 seconds (loop guard). Otherwise
   * the sign-in page, with "Continue with WorkEasy360". Never for API calls: they answer 401 as before.
   */
  router.get("/auto", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const next = parseReturnTo(req.query.next);
    const cookies = parseCookies(req.get("cookie"));
    const signInPage = new URL("/", adminOrigin).toString();
    const presented = cookies.get(options.sessionCookie);
    try {
      if (presented && (await identityRepo.resolveSession(db, presented))) return res.redirect(303, new URL(next ?? "/", adminOrigin).toString());
    } catch {
      return res.redirect(303, signInPage);
    }
    if (!settings.ssoOnly || cookies.has(markerCookie) || cookies.has(guardCookie)) return res.redirect(303, signInPage);
    res.append("Set-Cookie", serializeCookie(guardCookie, "1", { path: "/", secure, maxAgeSeconds: AUTO_START_GUARD_SECONDS }));
    const start = new URL("/auth/workeasy360/start", adminOrigin);
    if (next) start.searchParams.set("next", next);
    res.redirect(303, start.toString());
  });

  router.get("/start", signInCeiling(MAX_STARTS_PER_MINUTE, "started"), async (req, res) => {
    res.set("Cache-Control", "no-store");
    const raw = typeof req.query.organization === "string" ? req.query.organization : "";
    // Only a UUID is forwarded; anything else is dropped and the provider shows its own chooser.
    const organizationId = UUID_PATTERN.test(raw) ? raw.toLowerCase() : undefined;
    // `next` is the integration guide's name (§6b.1); `returnTo` the one this product used first.
    const returnTo = parseReturnTo(req.query.next) ?? parseReturnTo(req.query.returnTo);
    try {
      const request = await client.beginLogin({ organizationId });
      const flowId = randomBytes(32).toString("base64url");
      await workeasy360Repo.saveLoginFlow(
        db,
        flowId,
        { state: request.state, nonce: request.nonce, codeVerifier: request.codeVerifier, organizationId: organizationId ?? null, returnTo: returnTo ?? null },
        FLOW_TTL_SECONDS,
      );
      res.append("Set-Cookie", serializeCookie(flowCookie, flowId, { path: flowCookiePath, secure, maxAgeSeconds: FLOW_TTL_SECONDS }));
      res.redirect(302, request.url.toString());
    } catch (err) {
      fail(res, codeForError(err), describe(err));
    }
  });

  router.get("/callback", signInCeiling(MAX_CALLBACKS_PER_MINUTE, "completed"), async (req, res) => {
    res.set("Cache-Control", "no-store");
    // The flow is single use: taken (and its cookie dropped) before anything is checked.
    res.append("Set-Cookie", clearCookie(flowCookie, { path: flowCookiePath, secure }));
    const cookies = parseCookies(req.get("cookie"));
    const flowId = cookies.get(flowCookie);
    let flow;
    try {
      flow = flowId && /^[A-Za-z0-9_-]{43}$/.test(flowId) ? await workeasy360Repo.takeLoginFlow(db, flowId) : undefined;
    } catch (err) {
      return fail(res, "unavailable", describe(err));
    }
    const query = new URLSearchParams();
    for (const name of ["code", "state", "error", "iss"]) {
      const value = req.query[name];
      if (typeof value === "string") query.set(name, value.slice(0, MAX_CODE_LENGTH + 1));
    }
    if (!flow) {
      const providerError = query.get("error");
      if (providerError) return fail(res, PROVIDER_ERRORS[providerError] ?? "refused", `provider returned ${providerError.slice(0, 64)} without a pending flow`);
      return fail(res, "expired", "no pending sign-in for this browser");
    }
    if (!query.get("error") && (query.get("code") ?? "").length > MAX_CODE_LENGTH) return fail(res, "refused", "no usable code");

    try {
      const identity = await client.completeLogin(query, flow);
      if (flow.organizationId && identity.organizationId !== flow.organizationId) {
        // The launcher asked for one organization and the token is for another: land nowhere.
        throw new SignInRefused("wrong_organization", "organization_id differs from the launcher's");
      }

      // Entitlement when the person arrives (integration guide §7): a denial has a page of its own.
      const access = await entitlements.check(identity.organizationId, { subject: identity.subject, fresh: true });
      if (access.status === "refused") throw new SignInRefused("access_unverified", "the provider refused this product's client");
      if (!access.allowed) throw new SignInRefused("not_entitled", `entitlement denied (${access.reason})`, access.reason);

      const outcome = await workeasy360Repo.provisionSignIn(db, {
        issuer: identity.issuer,
        subject: identity.subject,
        displayName: identity.name ?? identity.email,
        organizationId: identity.organizationId,
        // product_role decides the role of a first membership only; an existing one keeps its role.
        defaultRole: joinRole(identity.productRole, settings.defaultRole),
        provisionStores: settings.provisionStores,
        requestId: requestIdOf(res),
      });
      if (outcome.kind === "refused") throw new SignInRefused(outcome.code, outcome.detail);

      // Account switching and fixation: whatever session this browser holds ends here.
      const presented = cookies.get(options.sessionCookie);
      const previous = presented ? await identityRepo.resolveSession(db, presented) : undefined;
      if (previous) await identityRepo.revokeSession(db, previous);

      const session = await identityRepo.createSession(db, outcome.userId, options.sessionTtlMs, {
        issuer: identity.issuer,
        subject: identity.subject,
        sid: identity.sid,
        organizationId: identity.organizationId,
        idToken: identity.idToken,
      });
      res.append(
        "Set-Cookie",
        serializeCookie(options.sessionCookie, session.token, { path: "/", secure, maxAgeSeconds: options.sessionTtlMs / 1000 }),
      );
      // Signed in again: automatic starts may resume, and the loop guard has done its job.
      res.append("Set-Cookie", clearCookie(markerCookie, { path: "/", secure }));
      res.append("Set-Cookie", clearCookie(guardCookie, { path: "/", secure }));
      requestLog(res, logger).info(
        {
          userId: outcome.userId,
          stores: outcome.storeIds.length,
          joined: outcome.joined.length,
          sessionId: session.sessionId,
          entitlement: access.status,
          sid: Boolean(identity.sid),
        },
        "user signed in with WorkEasy360",
      );
      // One store: straight to it. Several: the chooser lists this organization's. None yet: create the first.
      const asked = flow.returnTo ? STORE_PATH.exec(flow.returnTo)?.[1]?.toLowerCase() : undefined;
      const returnTo = asked && outcome.storeIds.includes(asked) ? flow.returnTo : undefined;
      const only = outcome.storeIds.length === 1 ? `/s/${outcome.storeIds[0]}` : "/";
      res.redirect(303, new URL(returnTo ?? only, adminOrigin).toString());
    } catch (err) {
      fail(res, codeForError(err), describe(err), err instanceof SignInRefused ? err.reason : undefined);
    }
  });

  const logoutCeiling = ceiling(MAX_LOGOUTS_PER_MINUTE, (res) => {
    res.set("Cache-Control", "no-store");
    res.status(429).json({ error: "temporarily_unavailable" });
  });
  router.post("/backchannel-logout", logoutCeiling, express.urlencoded({ extended: false, limit: "32kb" }), async (req, res) => {
    res.set("Cache-Control", "no-store");
    const log = requestLog(res, logger);
    const body = req.body as Record<string, unknown> | undefined;
    const raw = req.is("application/x-www-form-urlencoded") ? body?.logout_token : undefined;
    if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_LOGOUT_TOKEN_LENGTH) {
      log.warn({ detail: "no logout_token form field" }, "workeasy360 logout token rejected");
      res.status(400).json({ error: "invalid_request" });
      return;
    }
    let token;
    try {
      token = await client.verifyLogoutToken(raw);
    } catch (err) {
      if (err instanceof Workeasy360Error && err.code === "invalid_token") {
        log.warn({ detail: err.detail }, "workeasy360 logout token rejected");
        res.status(400).json({ error: "invalid_request" });
        return;
      }
      // The key set could not be read: not the token's fault, so the provider delivers it again.
      log.error({ detail: describe(err) }, "workeasy360 logout token could not be verified");
      res.status(503).json({ error: "temporarily_unavailable" });
      return;
    }
    try {
      const outcome = await workeasy360Repo.endSessions(db, {
        issuer: client.issuer,
        jti: token.jti,
        subject: token.sub,
        sid: token.sid,
        acceptableUntil: token.acceptableUntil,
      });
      log.info(
        { jti: token.jti, by: token.sid ? "sid" : "sub", replayed: outcome.replayed, sessionsEnded: outcome.replayed ? 0 : outcome.sessionsEnded },
        "workeasy360 back-channel logout",
      );
      // A duplicate is a success too: delivery is at least once.
      res.status(200).end();
    } catch (err) {
      log.error({ detail: describe(err) }, "workeasy360 back-channel logout failed");
      res.status(503).json({ error: "temporarily_unavailable" });
    }
  });

  return router;
}
