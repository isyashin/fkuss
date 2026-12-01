import { afterAll, beforeAll, expect, it } from "vitest";
import { createServer, request } from "node:http";
import { createRequire } from "node:module";
import { createTenantRegistry, tenantKey } from "../runtime/tenant-context.cjs";
const require = createRequire(import.meta.url);
const { createEcoHandler } = require("../runtime/eco-handler.cjs");
const registry = createTenantRegistry(["alpha", "beta"].map(slug => ({ slug, domains: [`${slug}.eco.test`], env: { DATABASE_URL: `postgresql://${slug}:test@pg/${slug}`, CONTENT_DIR: `/sites/${slug}` } })));
const server = createServer(createEcoHandler(() => registry, async (_req: unknown, res: import("node:http").ServerResponse) => {
  await new Promise(resolve => setTimeout(resolve, Math.random() * 5));
  res.end(tenantKey());
}));
let port: number;
beforeAll(async () => { await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve)); port = (server.address() as import("node:net").AddressInfo).port; });
afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
function get(host: string, pathname = "/") { return new Promise<{ status: number; body: string }>((resolve, reject) => {
  const req = request({ host: "127.0.0.1", port, path: pathname, headers: { Host: host, "x-fkuss-tenant": "beta", "x-forwarded-host": "beta.eco.test" } }, res => { let body = ""; res.on("data", chunk => body += chunk); res.on("end", () => resolve({ status: res.statusCode!, body })); });
  req.on("error", reject); req.end();
}); }
it("selects from the actual Host and isolates simultaneous HTTP requests", async () => {
  const responses = await Promise.all(Array.from({ length: 40 }, (_, i) => get(`${i % 2 ? "alpha" : "beta"}.eco.test`)));
  responses.forEach((result, i) => expect(result).toEqual({ status: 200, body: i % 2 ? "alpha" : "beta" }));
});
it("rejects unknown hosts and the unsafe shared image cache", async () => {
  expect((await get("evil.test")).status).toBe(421);
  expect((await get("alpha.eco.test", "/_next/image?url=/content-asset/logo.png&w=64&q=75")).status).toBe(404);
});
