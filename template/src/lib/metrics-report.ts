import { runtimeEnv } from "@/lib/tenancy";
/** Ядро репортёра метрик: агрегаты из БД → платформа. */
import { getPrisma } from "./db";
import { getPageViews } from "./metrics-counter";

export async function runMetricsReport(): Promise<Record<string, unknown>> {
  const platformUrl = runtimeEnv().PLATFORM_URL;
  const siteKey = runtimeEnv().SITE_KEY;
  if (!platformUrl || !siteKey) {
    throw new Error("Нужны PLATFORM_URL и SITE_KEY");
  }

  const prisma = getPrisma();

  const date = new Date().toISOString().slice(0, 10);
  const dayStart = new Date(`${date}T00:00:00Z`);
  const dayEnd = new Date(`${date}T23:59:59Z`);

  const [ordersAgg, bookingsCount, pageViews] = await Promise.all([
    prisma.order.aggregate({
      where: { createdAt: { gte: dayStart, lte: dayEnd }, status: { not: "cancelled" } },
      _count: true,
      _sum: { total: true },
    }),
    prisma.reservation.count({
      where: { createdAt: { gte: dayStart, lte: dayEnd }, status: { not: "cancelled" } },
    }),
    getPageViews(date),
  ]);

  const payload = {
    date,
    ordersCount: ordersAgg._count,
    ordersSum: Math.round((ordersAgg._sum.total ?? 0) * 100),
    bookingsCount,
    pageViews,
  };

  const response = await fetch(`${platformUrl}/api/metrics`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Site-Key": siteKey },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw new Error(`Платформа ответила ${response.status}`);
  }
  return payload;
}
