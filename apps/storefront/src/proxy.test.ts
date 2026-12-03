import { describe, expect, it } from "vitest";
import { platformHosts } from "./proxy";

/** The storefront's own addresses pass through; any other host is looked up as a merchant's custom domain. */
describe("platform hosts", () => {
  it("is the storefront's public address and localhost", () => {
    expect([...platformHosts({ STOREFRONT_PUBLIC_URL: "https://commerce.workeasy360.com" })]).toEqual(["localhost", "127.0.0.1", "commerce.workeasy360.com"]);
  });

  it("adds the aliases the hosting gateway also routes here, and ignores anything that isn't a hostname", () => {
    const hosts = platformHosts({ STOREFRONT_PUBLIC_URL: "https://commerce.workeasy360.com", STOREFRONT_HOST_ALIASES: " Shop.WorkEasy360.com , ,https://x.example/,bad host" });
    expect(hosts.has("shop.workeasy360.com")).toBe(true);
    expect(hosts.has("commerce.workeasy360.com")).toBe(true);
    expect(hosts.size).toBe(4);
  });
});
