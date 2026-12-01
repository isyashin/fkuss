import { afterEach, describe, expect, it, vi } from "vitest";
import { createTenantRegistry, runWithTenant, runtimeEnv, tenantKey } from "../runtime/tenant-context.cjs";
import { getContentDir } from "@/lib/content-dir";
import { rateLimit } from "@/lib/rate-limit";
import { getPaymentProvider } from "@/lib/payments";
import { getSmtpConfig, GUEST_CABINET_DEFAULTS } from "@/lib/guest-cabinet";

const registry = () => createTenantRegistry([
  { slug: "alpha", domains: ["alpha.eco.test"], env: { DATABASE_URL: "postgresql://alpha:test@pg/alpha", CONTENT_DIR: "/sites/alpha/content", SITE_KEY: "alpha-test-key", ECO_TEST_MODE: "1" } },
  { slug: "beta", domains: ["beta.eco.test"], env: { DATABASE_URL: "postgresql://beta:test@pg/beta", CONTENT_DIR: "/sites/beta/content", SITE_KEY: "beta-test-key", ECO_TEST_MODE: "1" } },
]);

afterEach(() => vi.unstubAllEnvs());

describe("Eco tenant isolation", () => {
  it("resolves only registered hosts and rejects ambiguous configuration", () => {
    const tenants = registry();
    expect(tenants.resolve("ALPHA.ECO.TEST:443")?.slug).toBe("alpha");
    expect(tenants.resolve("alpha.eco.test.evil.test")).toBeNull();
    expect(tenants.resolve("alpha.eco.test@beta.eco.test")).toBeNull();
    expect(tenants.resolve("localhost")).toBeNull();
    expect(() => createTenantRegistry([
      { slug: "a", domains: ["same.eco.test"], env: { DATABASE_URL: "postgresql://a:test@pg/a", CONTENT_DIR: "/sites/a" } },
      { slug: "b", domains: ["same.eco.test"], env: { DATABASE_URL: "postgresql://b:test@pg/b", CONTENT_DIR: "/sites/b" } },
    ])).toThrow();
  });

  it("keeps database credentials and content separate across interleaved async work", async () => {
    vi.stubEnv("FKUSS_ECO", "1");
    const tenants = registry();
    await Promise.all(Array.from({ length: 30 }, (_, index) => {
      const slug = index % 2 ? "alpha" : "beta";
      return runWithTenant(tenants.resolve(`${slug}.eco.test`)!, async () => {
        await new Promise(resolve => setTimeout(resolve, index % 4));
        expect(tenantKey()).toBe(slug);
        expect(runtimeEnv().SITE_KEY).toBe(`${slug}-test-key`);
        expect(runtimeEnv().DATABASE_URL?.endsWith(`/${slug}`)).toBe(true);
        expect(getContentDir().replaceAll("\\", "/").endsWith(`/sites/${slug}/content`)).toBe(true);
      });
    }));
  });

  it("fails closed outside a tenant context instead of falling back to process credentials", () => {
    vi.stubEnv("FKUSS_ECO", "1");
    vi.stubEnv("DATABASE_URL", "postgresql://legacy:test@pg/legacy");
    expect(() => runtimeEnv()).toThrow(/tenant/i);
    expect(() => getContentDir()).toThrow(/tenant/i);
  });

  it("does not carry rate limits across tenants with matching client identifiers", () => {
    vi.stubEnv("FKUSS_ECO", "1");
    const tenants = registry();
    const key = `eco-test-${Date.now()}`;
    runWithTenant(tenants.resolve("alpha.eco.test")!, () => {
      expect(rateLimit(key, 1, 60_000)).toBe(true);
      expect(rateLimit(key, 1, 60_000)).toBe(false);
    });
    runWithTenant(tenants.resolve("beta.eco.test")!, () => expect(rateLimit(key, 1, 60_000)).toBe(true));
  });

  it("cannot select a real acquiring provider in test mode even when credentials exist", () => {
    vi.stubEnv("FKUSS_ECO", "1");
    const tenants = createTenantRegistry([{ slug: "a", domains: ["a.eco.test"], env: {
      DATABASE_URL: "postgresql://a:test@pg/a", CONTENT_DIR: "/sites/a", ECO_TEST_MODE: "1",
      YOOKASSA_SHOP_ID: "test-shop", YOOKASSA_SECRET: "fixture-only",
    } }]);
    runWithTenant(tenants.resolve("a.eco.test")!, () => {
      expect(getPaymentProvider("yookassa")).toBeNull();
      expect(getPaymentProvider("mock")).not.toBeNull();
    });
  });

  it("routes test OTP to the internal mailbox despite a copied live SMTP setting", () => {
    const config = getSmtpConfig({ ...GUEST_CABINET_DEFAULTS, smtpUrl: "smtp://live.invalid:25" }, {
      ECO_TEST_MODE: "1", SMTP_URL: "smtp://live.invalid:25", ECO_SMTP_URL: "smtp://eco-mail:1025", SMTP_FROM: "test@eco.test",
    });
    expect(config.url).toBe("smtp://eco-mail:1025");
    expect(getSmtpConfig(GUEST_CABINET_DEFAULTS, { ECO_TEST_MODE: "1", SMTP_URL: "smtp://live.invalid:25" }).url).toBe("");
    expect(getSmtpConfig(GUEST_CABINET_DEFAULTS, { ECO_TEST_MODE: "1", ECO_SMTP_URL: "smtp://live.invalid:25" }).url).toBe("");
  });
});
