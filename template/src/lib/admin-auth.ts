import { runtimeEnv } from "@/lib/tenancy";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getPrisma } from "./db";
import { authenticateAdmin, hasAdminPermission, resolveAdminSession, revokeAdminSession, type AdminActor, type AdminPermission } from "./admin-users";
import { isPinUnlocked } from "./admin-pin";

import { ADMIN_SESSION_COOKIE as ADMIN_COOKIE } from "./auth-cookie-names";
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

export async function loginAdmin(login: string, password: string): Promise<boolean> {
  const result = await authenticateAdmin(getPrisma(), login, password);
  if (!result) return false;
  (await cookies()).set(ADMIN_COOKIE, result.token, {
    httpOnly: true,
    sameSite: "strict",
    secure: process.env.NODE_ENV === "production" && runtimeEnv().INSECURE_HTTP !== "1",
    maxAge: SESSION_TTL_SECONDS,
    path: "/",
  });
  return true;
}

export async function getAdminActor(): Promise<AdminActor | null> {
  const token = (await cookies()).get(ADMIN_COOKIE)?.value;
  return resolveAdminSession(getPrisma(), token);
}

export async function isAdmin(permission: AdminPermission = "manage"): Promise<boolean> {
  const actor = await getAdminActor();
  return actor !== null && (await hasPermissionWithUnlock(actor, permission));
}

/** Сотрудник с валидным PIN-unlock получает уровень владельца на сессию. */
async function hasPermissionWithUnlock(actor: AdminActor, permission: AdminPermission): Promise<boolean> {
  if (hasAdminPermission(actor, permission)) return true;
  return permission === "manage" && actor.role === "staff" && (await isPinUnlocked(actor.id));
}

export async function requireAdminPermission(permission: AdminPermission): Promise<AdminActor> {
  const actor = await getAdminActor();
  if (!actor) redirect("/admin/login");
  if (!(await hasPermissionWithUnlock(actor, permission))) {
    // Сотрудник без PIN при попытке открыть владельческий раздел — на экран ввода PIN.
    redirect(actor.role === "staff" && permission === "manage" ? "/admin/settings?pin=1" : "/admin");
  }
  return actor;
}

export async function logoutAdmin(installId?: string): Promise<void> {
  const jar = await cookies();
  const prisma = getPrisma();
  const token = jar.get(ADMIN_COOKIE)?.value;
  // Актор нужен ДО отзыва сессии: отключаем подписки именно этого пользователя
  const actor = await resolveAdminSession(prisma, token);
  await revokeAdminSession(prisma, token);
  const { ADMIN_INSTALL_COOKIE } = await import("./admin-push");
  const candidate = installId ?? jar.get(ADMIN_INSTALL_COOKIE)?.value;
  if (candidate && /^[A-Za-z0-9_-]{8,64}$/.test(candidate) && actor) {
    // Выход на устройстве отзывает подписку этого устройства; остальные
    // устройства пользователя продолжают получать push.
    const { revokePushInstall } = await import("./admin-push");
    await revokePushInstall(prisma, candidate, actor.id).catch(() => {});
  }
  jar.delete(ADMIN_COOKIE);
  jar.delete(ADMIN_INSTALL_COOKIE);
}
