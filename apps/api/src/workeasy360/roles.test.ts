import { describe, expect, it } from "vitest";
import { joinRole } from "./roles.js";

/** ADR-078's product_role, mapped to a store role for a first membership only (roles.ts). */
describe("product_role mapping", () => {
  it.each([
    ["admin", "admin"],
    ["member", "staff"],
    ["viewer", "analyst"],
    ["fulfillment", "fulfillment"],
  ])("maps %s to %s", (claim, role) => {
    expect(joinRole(claim, "staff")).toBe(role);
  });

  it("gives the default role for an unknown, absent or malformed claim", () => {
    expect(joinRole("cashier", "staff")).toBe("staff");
    expect(joinRole(undefined, "analyst")).toBe("analyst");
    expect(joinRole(null, "staff")).toBe("staff");
    expect(joinRole(42, "staff")).toBe("staff");
    // The claim's shape: ^[a-z][a-z0-9_]{1,31}$.
    expect(joinRole("Admin", "staff")).toBe("staff");
    expect(joinRole("a", "staff")).toBe("staff");
    expect(joinRole(`admin${"x".repeat(40)}`, "staff")).toBe("staff");
    expect(joinRole("admin ", "staff")).toBe("staff");
  });

  it("never gives owner, whatever the claim says", () => {
    for (const claim of ["owner", "super_admin", "superuser", "is_staff", "organization_owner", "__proto__", "constructor"]) {
      expect(joinRole(claim, "staff")).toBe("staff");
    }
  });
});
