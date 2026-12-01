import { runtimeEnv, currentTenant, tenantCache } from "@/lib/tenancy";
/** Доступ к биллингу платформы по site key (серверная сторона). */

export interface SiteBilling {
  name: string;
  slug: string;
  state: string;
  balanceKopecks: number;
  daysLeft: number;
  tariff: { name: string; monthlyPrice: number } | null;
  invoices: { id: number; amountKopecks: number; status: string; createdAt: string }[];
  metrics: {
    date: string;
    ordersCount: number;
    ordersSumKopecks: number;
    bookingsCount: number;
    pageViews: number;
  }[];
}

export function platformConfigured(): boolean {
  return Boolean(runtimeEnv().PLATFORM_URL && runtimeEnv().SITE_KEY);
}

const BILLING_CACHE_MS = 60_000;
type BillingCache = { at: number; data: SiteBilling | null } | null;
const legacyCache: { value: BillingCache } = { value: null };
function billingCacheHolder(): { value: BillingCache } {
  return currentTenant() ? tenantCache("billing", () => ({ value: null as BillingCache }))! : legacyCache;
}

/**
 * Биллинг платформы с таймаутом и коротким кэшем: страницы админки не должны
 * ждать недоступную платформу — лимит 3 с + данные не старше минуты.
 */
export async function fetchMyBilling(): Promise<SiteBilling | null> {
  if (!platformConfigured()) return null;
  const billingCache = billingCacheHolder().value;
  if (billingCache && Date.now() - billingCache.at < BILLING_CACHE_MS) return billingCache.data;
  let data: SiteBilling | null = null;
  try {
    const response = await fetch(`${runtimeEnv().PLATFORM_URL}/api/sites/me`, {
      headers: { "X-Site-Key": runtimeEnv().SITE_KEY! },
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
    });
    if (response.ok) data = (await response.json()) as SiteBilling;
  } catch {
    data = null;
  }
  billingCacheHolder().value = { at: Date.now(), data };
  return data;
}

function invalidateBillingCache(): void {
  billingCacheHolder().value = null;
}

export async function requestTopup(
  amountRub: number,
  returnUrl?: string,
): Promise<{ confirmationUrl?: string; error?: string }> {
  if (!platformConfigured()) return { error: "Платформа не подключена" };
  try {
    const response = await fetch(`${runtimeEnv().PLATFORM_URL}/api/billing/topup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Site-Key": runtimeEnv().SITE_KEY! },
      body: JSON.stringify({ amountRub, returnUrl }),
      signal: AbortSignal.timeout(5000),
    });
    const data = await response.json();
    if (!response.ok) return { error: data.error ?? "Ошибка платформы" };
    invalidateBillingCache();
    return { confirmationUrl: data.confirmationUrl };
  } catch {
    return { error: "Платформа недоступна" };
  }
}
