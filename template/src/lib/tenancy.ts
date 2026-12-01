/** Server-only access to the request's verified tenant. Never mutate process.env. */
export { currentTenant, runtimeEnv, tenantKey, tenantCache, withTenantTask } from "../../runtime/tenant-context.cjs";
export type { Tenant } from "../../runtime/tenant-context.cjs";
