/** Test mail can only reach the isolated SMTP sink, never copied credentials. */
export function smtpUrl(env: Record<string, string | undefined> = process.env): string {
  if (env.ECO_TEST_MODE !== "1") return env.SMTP_URL || "";
  try {
    const sink = new URL(env.ECO_SMTP_URL || "");
    if (sink.protocol === "smtp:" && ["mail", "eco-mail", "localhost", "127.0.0.1"].includes(sink.hostname) && sink.port === "1025") return sink.href;
  } catch { /* Fail closed. */ }
  return "";
}
