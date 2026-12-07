import type { MembershipRole } from "@workeasy/database";
import { PRODUCT_ROLE_PATTERN } from "./client.js";

/** Roles a WorkEasy360 sign-in may give: every store role except owner, which only the store's creator holds. */
export type JoinRole = Exclude<MembershipRole, "owner">;

/**
 * ADR-078's `product_role` claim mapped to this product's store roles, for a
 * person joining an organization's store for the first time.
 *
 * PROVISIONAL: the platform's table for ai_commerce (docs/auto-trial/
 * product-roles.md, section 3) was not available when this was written. These
 * are the obvious names; change only this map when that table arrives.
 *
 * - No claim, a malformed one or an unknown one gives the default role.
 * - Nothing here gives owner: a claim never makes anyone a store's owner, and
 *   `organization_roles` is never read at all.
 * - The role is applied only when the membership is created; an existing
 *   membership keeps the role a store administrator gave it
 *   (workeasy360Repo.provisionSignIn).
 */
export const PRODUCT_ROLE_MAP: Readonly<Record<string, JoinRole>> = {
  admin: "admin",
  member: "staff",
  staff: "staff",
  fulfillment: "fulfillment",
  viewer: "analyst",
  analyst: "analyst",
};

export function joinRole(claim: unknown, fallback: JoinRole): JoinRole {
  if (typeof claim !== "string" || !PRODUCT_ROLE_PATTERN.test(claim)) return fallback;
  return Object.hasOwn(PRODUCT_ROLE_MAP, claim) ? PRODUCT_ROLE_MAP[claim]! : fallback;
}
