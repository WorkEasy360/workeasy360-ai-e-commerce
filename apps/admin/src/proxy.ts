import { NextResponse, type NextRequest } from "next/server";

/**
 * One login (WorkEasy360 integration guide §6b): opening a store page with no
 * session of ours goes to the API's /auth/workeasy360/auto, which starts a
 * WorkEasy360 sign-in when this deployment is SSO-only and shows the sign-in
 * page otherwise. The API also applies the sign-out marker and the 60-second
 * loop guard, so this only decides "page navigation without a session".
 *
 * - Only full page loads of /s/...: the sign-in page ("/") and invitation
 *   links are never redirected, and neither is anything under /api or /auth.
 * - A session cookie that is present but no longer valid is left alone: the
 *   page explains that the session ended instead of replacing it silently.
 */
const SESSION_COOKIES = ["__Host-wec_session", "wec_session"];

export function proxy(request: NextRequest) {
  if (request.method !== "GET") return NextResponse.next();
  // Client-side navigation and prefetch requests are data fetches, not page loads.
  if (request.headers.has("rsc") || request.headers.has("next-router-prefetch")) return NextResponse.next();
  if (SESSION_COOKIES.some((name) => request.cookies.has(name))) return NextResponse.next();
  const target = new URL("/auth/workeasy360/auto", request.url);
  target.searchParams.set("next", request.nextUrl.pathname);
  return NextResponse.redirect(target, 303);
}

export const config = {
  matcher: ["/s/:path*"],
};
