import { PrismaClient } from "@/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { currentTenant, runtimeEnv, type Tenant } from "./tenancy";

type Entry = { client: PrismaClient; pool: Pool; url: string; touched: number; contexts: Set<Tenant> };
const state = globalThis as unknown as { prisma?: PrismaClient; ecoPrisma?: Map<string, Entry>; ecoPrismaTimer?: ReturnType<typeof setInterval> };
const clients = state.ecoPrisma ??= new Map<string, Entry>();
const integer = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
};

function disposable(entry: Entry): boolean {
  return entry.pool.waitingCount === 0 && entry.pool.totalCount === entry.pool.idleCount &&
    !Array.from(entry.contexts).some(context => context.activeRequests > 0);
}
function release(slug: string, entry: Entry): void {
  clients.delete(slug);
  void entry.client.$disconnect().then(() => entry.pool.end()).catch(() => undefined);
}
function sweep(): void {
  const now = Date.now();
  for (const [slug, entry] of clients) {
    if (!disposable(entry) || now - entry.touched <= integer("ECO_CLIENT_IDLE_MS", 60_000)) continue;
    release(slug, entry);
  }
}

export function getPrisma(): PrismaClient {
  const env = runtimeEnv();
  const tenant = currentTenant();
  if (!tenant) {
    if (!state.prisma) state.prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL! }) });
    return state.prisma;
  }
  if (!state.ecoPrismaTimer) {
    state.ecoPrismaTimer = setInterval(sweep, 15_000);
    state.ecoPrismaTimer.unref();
  }
  let entry = clients.get(tenant.slug);
  if (entry && entry.url !== env.DATABASE_URL) throw new Error("Tenant database configuration changed; restart safely");
  if (!entry) {
    sweep();
    const capacity = integer("ECO_MAX_ACTIVE_TENANTS", 16);
    if (clients.size >= capacity) {
      const idle = [...clients.entries()].filter(([, value]) => disposable(value)).sort((a, b) => a[1].touched - b[1].touched)[0];
      if (idle) release(...idle);
    }
    if (clients.size >= capacity) throw new Error("Tenant connection capacity reached");
    const pool = new Pool({ connectionString: env.DATABASE_URL, max: integer("ECO_DB_POOL_MAX", 2), min: 0, idleTimeoutMillis: 5_000, connectionTimeoutMillis: 5_000 });
    entry = { client: new PrismaClient({ adapter: new PrismaPg(pool) }), pool, url: env.DATABASE_URL!, touched: Date.now(), contexts: new Set() };
    clients.set(tenant.slug, entry);
  }
  entry.touched = Date.now();
  for (const context of entry.contexts) if (context.activeRequests === 0) entry.contexts.delete(context);
  entry.contexts.add(tenant);
  return entry.client;
}
