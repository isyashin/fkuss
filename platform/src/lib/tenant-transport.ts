/** Explicit internal HTTP transport: Node fetch discards a custom Host header. */
import http from "node:http";
import https from "node:https";
export function tenantRequest(base: string, host: string, pathname: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Response> {
  if (!/^[a-z0-9.-]+$/i.test(host)) return Promise.reject(new Error("Invalid tenant host"));
  const url = new URL(pathname, base);
  const transport = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.request(url, { method: options.method ?? "GET", headers: { ...options.headers, Host: host }, signal: AbortSignal.timeout(3000) }, response => {
      const chunks: Buffer[] = []; let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 1024 * 1024) { response.destroy(new Error("Tenant response too large")); return; }
        chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => resolve(new Response(response.statusCode === 204 ? null : Buffer.concat(chunks), { status: response.statusCode ?? 502, headers: { "Content-Type": "application/json" } })));
    });
    request.on("error", reject); request.end(options.body);
  });
}
