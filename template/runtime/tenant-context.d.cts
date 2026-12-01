export type TenantInput = { slug: string; domains: string[]; env: Record<string, string | undefined>; state?: string };
export type Tenant = TenantInput & { cache: Map<string, unknown>; activeRequests: number };
export function normalizeHost(value: string | undefined): string | null;
export function createTenantRegistry(entries: TenantInput[]): { tenants: Tenant[]; resolve(host: string | undefined): Tenant | null };
export function currentTenant(): Tenant | undefined;
export function runWithTenant<T>(tenant: Tenant, fn: () => T): T;
export function runtimeEnv(): Record<string, string | undefined>;
export function tenantKey(): string;
export function tenantCache<T>(name: string, create: () => T): T | null;

export function withTenantTask<T>(fn: () => Promise<T>): Promise<T>;
