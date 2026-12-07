import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { config, proxy } from "./proxy";

/** One login: a store page opened with no session goes to the API's automatic start (integration guide §6b). */
const page = (path: string, init: { method?: string; headers?: Record<string, string> } = {}) =>
  new NextRequest(new URL(path, "https://commerce-admin.workeasy360.com"), init);

describe("admin proxy", () => {
  it("sends a store page with no session to /auth/workeasy360/auto with the page as next", () => {
    const res = proxy(page("/s/5b1f7a3c-2d4e-4f60-8a9b-0c1d2e3f4a5b/orders?tab=unpaid"));
    expect(res.status).toBe(303);
    const target = new URL(res.headers.get("location")!);
    expect(target.origin).toBe("https://commerce-admin.workeasy360.com");
    expect(target.pathname).toBe("/auth/workeasy360/auto");
    expect(target.searchParams.get("next")).toBe("/s/5b1f7a3c-2d4e-4f60-8a9b-0c1d2e3f4a5b/orders");
  });

  it("leaves alone a browser with a session cookie, even an expired one (its page explains)", () => {
    for (const cookie of ["__Host-wec_session=abc", "wec_session=abc"]) {
      expect(proxy(page("/s/x/orders", { headers: { cookie } })).headers.get("location")).toBeNull();
    }
  });

  it("never redirects client-side data fetches, prefetches or other methods", () => {
    expect(proxy(page("/s/x", { headers: { rsc: "1" } })).headers.get("location")).toBeNull();
    expect(proxy(page("/s/x", { headers: { "next-router-prefetch": "1" } })).headers.get("location")).toBeNull();
    expect(proxy(page("/s/x", { method: "POST" })).headers.get("location")).toBeNull();
  });

  it("runs only for store pages: never the sign-in page, invitations, /api or /auth", () => {
    expect(config.matcher).toEqual(["/s/:path*"]);
  });
});
