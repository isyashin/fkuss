import { smtpUrl } from "@/lib/smtp-config";
import { afterEach, expect, it, vi } from "vitest";
import { getPaymentProvider } from "@/lib/payments";
import { runBillingDaily } from "@/lib/billing-job";
afterEach(() => vi.unstubAllEnvs());
it("disables real acquiring while keeping the mock provider", () => {
  vi.stubEnv("ECO_TEST_MODE", "1");
  vi.stubEnv("YOOKASSA_SHOP_ID", "fixture-shop"); vi.stubEnv("YOOKASSA_SECRET", "fixture-only");
  expect(getPaymentProvider("yookassa")).toBeNull();
  expect(getPaymentProvider("mock")).not.toBeNull();
});
it("does not even connect to a database for automatic billing in Eco test mode", async () => {
  vi.stubEnv("ECO_TEST_MODE", "1"); vi.stubEnv("DATABASE_URL", "postgresql://not-used:test@127.0.0.1:1/not_used");
  expect(await runBillingDaily()).toEqual(["Automatic billing disabled in Eco test mode"]);
});

it("never sends test mail through a copied external SMTP URL", () => {
  expect(smtpUrl({ ECO_TEST_MODE: "1", SMTP_URL: "smtp://live.invalid:25" })).toBe("");
  expect(smtpUrl({ ECO_TEST_MODE: "1", ECO_SMTP_URL: "smtp://live.invalid:1025" })).toBe("");
  expect(smtpUrl({ ECO_TEST_MODE: "1", ECO_SMTP_URL: "smtp://mail:1025" })).toBe("smtp://mail:1025");
});
