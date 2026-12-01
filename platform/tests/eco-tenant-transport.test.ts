import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { tenantRequest } from "@/lib/tenant-transport";
let server: Server | undefined;
afterEach(() => new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve()));
describe("Eco internal transport", () => {
  it("preserves the restaurant Host over a shared internal address", async () => {
    server = createServer((req, res) => res.end(JSON.stringify({ host: req.headers.host, key: req.headers["x-site-key"] })));
    await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing port");
    const response = await tenantRequest(`http://127.0.0.1:${address.port}`, "alpha.eco.test", "/api/sites/owner-pin", { headers: { "X-Site-Key": "test-key" } });
    expect(await response.json()).toEqual({ host: "alpha.eco.test", key: "test-key" });
  });
});
