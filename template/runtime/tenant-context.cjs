/* eslint-disable @typescript-eslint/no-require-imports -- Native Node request context. */
"use strict";
const { AsyncLocalStorage } = require("node:async_hooks");
const path = require("node:path");
const storeKey = Symbol.for("fkuss.eco.tenant-storage.v1");
const storage = globalThis[storeKey] || (globalThis[storeKey] = new AsyncLocalStorage());

function normalizeHost(value) {
  if (typeof value !== "string" || !/^[a-z0-9.-]+(?::[0-9]{1,5})?$/i.test(value)) return null;
  const host = value.toLowerCase().replace(/:[0-9]+$/, "").replace(/\.$/, "");
  if (host.length > 253 || host.split(".").some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  return host;
}

function createTenantRegistry(entries) {
  if (!Array.isArray(entries) || !entries.length) throw new Error("Tenant registry must not be empty");
  const hosts = new Map(), slugs = new Set(), databases = new Set(), contentRoots = new Set();
  const tenants = entries.map(entry => {
    if (!/^[a-z0-9][a-z0-9-]{0,57}$/.test(entry.slug) || slugs.has(entry.slug)) throw new Error("Invalid or duplicate tenant slug");
    if (!entry.env?.DATABASE_URL || !entry.env?.CONTENT_DIR) throw new Error("Tenant database and content directory are required");
    const content = path.resolve(entry.env.CONTENT_DIR);
    if (!path.isAbsolute(entry.env.CONTENT_DIR) || contentRoots.has(content)) throw new Error("Tenants must use independent absolute content directories");
    contentRoots.add(content);
    const database = new URL(entry.env.DATABASE_URL);
    if (!["postgres:", "postgresql:"].includes(database.protocol) || !database.username || database.pathname.length < 2) throw new Error("Invalid tenant database configuration");
    const identity = `${database.hostname}:${database.port || "5432"}${database.pathname}`;
    if (databases.has(identity)) throw new Error("Tenants must use independent databases");
    databases.add(identity); slugs.add(entry.slug);
    if (!Array.isArray(entry.domains) || !entry.domains.length) throw new Error("Tenant domains are required");
    const env = { NODE_ENV: process.env.NODE_ENV, ...entry.env, FKUSS_ECO: "1" };
    if (process.env.ECO_TEST_MODE === "1") env.ECO_TEST_MODE = "1";
    const tenant = { slug: entry.slug, env: Object.freeze(env), domains: [], state: entry.state || "active", cache: new Map(), activeRequests: 0, lastUsedAt: 0 };
    if (!["active", "grace", "suspended"].includes(tenant.state)) throw new Error("Invalid tenant state");
    for (const raw of entry.domains) {
      const host = normalizeHost(raw);
      if (!host || hosts.has(host)) throw new Error("Invalid or duplicate tenant domain");
      tenant.domains.push(host); hosts.set(host, tenant);
    }
    Object.freeze(tenant.domains);
    return tenant;
  });
  return { tenants, resolve: host => hosts.get(normalizeHost(host)) || null };
}

function currentTenant() { return storage.getStore(); }
function runWithTenant(tenant, fn) { return storage.run(tenant, fn); }
async function withTenantTask(fn) {
  const tenant = currentTenant();
  if (!tenant) { runtimeEnv(); return fn(); }
  tenant.activeRequests++;
  try { return await fn(); } finally { tenant.activeRequests--; }
}
function runtimeEnv() {
  const tenant = currentTenant();
  if (tenant) return tenant.env;
  if (process.env.FKUSS_ECO === "1") throw new Error("Missing tenant context");
  return process.env;
}
function tenantKey() {
  const tenant = currentTenant();
  if (tenant) return tenant.slug;
  if (process.env.FKUSS_ECO === "1") throw new Error("Missing tenant context");
  return "legacy";
}
function tenantCache(name, create) {
  const tenant = currentTenant();
  if (!tenant) return null;
  if (!tenant.cache.has(name)) tenant.cache.set(name, create());
  return tenant.cache.get(name);
}
module.exports = { createTenantRegistry, normalizeHost, currentTenant, runWithTenant, runtimeEnv, tenantKey, tenantCache, withTenantTask };
