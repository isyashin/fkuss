import { runtimeEnv } from "@/lib/tenancy";
/**
 * Авторизация гостей: email + одноразовый 6-значный код.
 * Сессия — httpOnly cookie на 30 дней.
 */
import { cookies } from "next/headers";
import { createHash, randomInt } from "node:crypto";
import { getPrisma } from "./db";
import type { Customer, PrismaClient } from "@/generated/prisma/client";

import { GUEST_SESSION_COOKIE as SESSION_COOKIE, ORDER_CONFIRMATION_COOKIE, ORDER_CONFIRMATION_COOKIE_PATH, GUEST_ORDER_COOKIE } from "./auth-cookie-names";

const CODE_TTL_MS = 10 * 60 * 1000; // 10 минут
const CODE_MAX_ATTEMPTS = 3;
export const SESSION_TTL_DAYS = 30;

/** DEV-вход без почтового кода. Одного DEV_GUEST_LOGIN=1 недостаточно:
 *  на прод-сборке (NODE_ENV=production) требуется ещё SITE_ENV=dev. */
export function isDevGuestLoginEnabled(): boolean {
  return (
    runtimeEnv().DEV_GUEST_LOGIN === "1" &&
    (process.env.NODE_ENV !== "production" || runtimeEnv().SITE_ENV === "dev")
  );
}

/** Гостя регистрируем при первом входе и сразу открываем сессию. */
export async function issueGuestSession(prisma: PrismaClient, email: string): Promise<string> {
  const customer = await prisma.customer.upsert({
    where: { email },
    create: { email },
    update: {},
  });
  const session = await prisma.session.create({
    data: {
      customerId: customer.id,
      expiresAt: new Date(Date.now() + SESSION_TTL_DAYS * 24 * 3600 * 1000),
    },
  });
  return session.id;
}

/** httpOnly-cookie сессии. Вызывать только в route handler / server action. */
export async function attachGuestSession(sessionId: string): Promise<void> {
  const jar = await cookies();
  jar.set(SESSION_COOKIE, sessionId, {
    httpOnly: true,
    sameSite: "lax",
    // В проде HTTPS (Caddy). Флаг INSECURE_HTTP=1 — только для тестов по http.
    secure: process.env.NODE_ENV === "production" && runtimeEnv().INSECURE_HTTP !== "1",
    maxAge: SESSION_TTL_DAYS * 24 * 3600,
    path: "/",
  });
}

export async function requestAuthCode(email: string): Promise<{ devCode?: string; deliveryFailed?: boolean }> {
  const prisma = getPrisma();
  const code = String(randomInt(100000, 1000000));

  await prisma.authCode.create({
    data: { email, code, expiresAt: new Date(Date.now() + CODE_TTL_MS) },
  });

  try {
    const { sendMail } = await import("./mailer");
    await sendMail(email, "Код входа", `Ваш код входа: ${code}\n\nДействует 10 минут.`);
    return {};
  } catch {
    // Действующий код и адрес гостя не выводим в логи.
    console.warn("[auth] SMTP недоступен, код не доставлен");
    // Показ кода на экране: dev-override (AUTH_DEV_CODE), не-prod окружение
    // или явный выбор ресторана в настройках кабинета (authMode: "screen").
    const { getSiteSettings } = await import("./site");
    const { normalizeGuestCabinet } = await import("./guest-cabinet");
    const exposeCode =
      runtimeEnv().AUTH_DEV_CODE === "1" ||
      process.env.NODE_ENV !== "production" ||
      normalizeGuestCabinet(await getSiteSettings()).authMode === "screen";
    return exposeCode ? { devCode: code } : { deliveryFailed: true };
  }
}

export async function verifyAuthCode(
  email: string,
  code: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const prisma = getPrisma();
  const record = await prisma.authCode.findFirst({
    where: { email, usedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" },
  });

  if (!record) return { ok: false, reason: "Код истёк или не запрашивался" };
  if (record.attempts >= CODE_MAX_ATTEMPTS) {
    return { ok: false, reason: "Слишком много попыток. Запросите новый код." };
  }
  if (record.code !== code) {
    await prisma.authCode.update({ where: { id: record.id }, data: { attempts: { increment: 1 } } });
    return { ok: false, reason: "Неверный код" };
  }

  await prisma.authCode.update({ where: { id: record.id }, data: { usedAt: new Date() } });

  const sessionId = await issueGuestSession(prisma, email);
  await attachGuestSession(sessionId);

  return { ok: true };
}

export async function getSessionCustomer(): Promise<Customer | null> {
  const jar = await cookies();
  const sessionId = jar.get(SESSION_COOKIE)?.value;
  if (!sessionId) return null;
  const prisma = getPrisma();
  const session = await prisma.session.findUnique({
    where: { id: sessionId },
    include: { customer: true },
  });
  if (!session || session.expiresAt < new Date()) return null;
  return session.customer;
}

export async function logout(): Promise<void> {
  const jar = await cookies();
  const sessionId = jar.get(SESSION_COOKIE)?.value;
  if (sessionId) {
    const prisma = getPrisma();
    await prisma.session.deleteMany({ where: { id: sessionId } });
  }
  const tracking = jar.get(GUEST_ORDER_COOKIE)?.value;
  if (tracking && /^[A-Za-z0-9_-]{64}$/.test(tracking)) {
    await getPrisma().guestOrderSession.deleteMany({ where:{ id:createHash("sha256").update(tracking).digest("hex") } });
  }
  jar.delete(SESSION_COOKIE);
  jar.set(GUEST_ORDER_COOKIE, "", { path: "/", maxAge: 0, httpOnly: true, sameSite: "lax",
    secure: process.env.NODE_ENV === "production" && runtimeEnv().INSECURE_HTTP !== "1" });
  jar.set(ORDER_CONFIRMATION_COOKIE, "", {
    path: ORDER_CONFIRMATION_COOKIE_PATH, maxAge: 0, httpOnly: true, sameSite: "lax",
    secure: process.env.NODE_ENV === "production" && runtimeEnv().INSECURE_HTTP !== "1",
  });
}
