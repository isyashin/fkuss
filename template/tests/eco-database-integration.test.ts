import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { createTenantRegistry, runWithTenant } from "../runtime/tenant-context.cjs";
import { getPrisma } from "@/lib/db";
import { createAdminUser, authenticateAdmin, resolveAdminSession } from "@/lib/admin-users";
const enabled = Boolean(process.env.TEST_DATABASE_URL_2);
const prefix = `eco-${crypto.randomUUID()}`;
const suite = enabled ? describe : describe.skip;
suite("Eco real database isolation", () => {
  const registry = createTenantRegistry(["alpha", "beta"].map((slug, index) => ({ slug, domains: [`${slug}.eco.test`], env: {
    DATABASE_URL: index ? process.env.TEST_DATABASE_URL_2! : process.env.DATABASE_URL!, CONTENT_DIR: `/sites/${slug}`,
  } })));
  const a = registry.resolve("alpha.eco.test")!, b = registry.resolve("beta.eco.test")!;
  const clients = [runWithTenant(a, getPrisma), runWithTenant(b, getPrisma)];
  beforeAll(async () => {
    for (const [index, prisma] of clients.entries()) {
      await prisma.customer.create({ data: { id: prefix, email: `${prefix}@example.test`, name: index ? "Beta" : "Alpha" } });
      await prisma.order.create({ data: { id: prefix, customerId: prefix, type: "pickup", itemsTotal: index ? 900 : 100, total: index ? 900 : 100, customerName: "Isolation fixture", customerPhone: "+70000000000" } });
      await createAdminUser(prisma, { login: prefix, name: "Isolation fixture", password: prefix, role: "owner" });
    }
  });
  afterAll(async () => {
    for (const prisma of clients) {
      await prisma.order.deleteMany({ where: { id: prefix } });
      await prisma.customer.deleteMany({ where: { id: prefix } });
      await prisma.adminUser.deleteMany({ where: { login: prefix } });
      await prisma.$disconnect();
    }
  });
  it("keeps matching order IDs, customer IDs and emails separate under concurrent work", async () => {
    await Promise.all(Array.from({ length: 40 }, (_, index) => runWithTenant(index % 2 ? a : b, async () => {
      await new Promise(resolve => setTimeout(resolve, index % 4));
      const prisma = getPrisma();
      const order = await prisma.order.findUniqueOrThrow({ where: { id: prefix }, include: { customer: true } });
      expect(order.total).toBe(index % 2 ? 100 : 900);
      expect(order.customer?.name).toBe(index % 2 ? "Alpha" : "Beta");
    })));
  });
  it("rejects an admin session copied to another restaurant", async () => {
    const session = await runWithTenant(a, () => authenticateAdmin(getPrisma(), prefix, prefix));
    expect(session).not.toBeNull();
    expect(await runWithTenant(b, () => resolveAdminSession(getPrisma(), session!.token))).toBeNull();
  });
  it("does not grant a tenant role access to another database", async () => {
    const original = new URL(process.env.DATABASE_URL!);
    const other = new URL(process.env.TEST_DATABASE_URL_2!);
    // CI's administrative fixture role can own both DBs. The dev isolation
    // fixture deliberately uses separate roles and verifies CONNECT rights.
    if (original.username === other.username) return;
    original.pathname = other.pathname;
    const client = new Client({ connectionString: original.toString(), connectionTimeoutMillis: 3000 });
    try { await expect(client.connect()).rejects.toThrow(); } finally { await client.end().catch(() => undefined); }
  });
});
