import { runtimeEnv } from "@/lib/tenancy";
import type { Metadata } from "next";
import Script from "next/script";
import { headers } from "next/headers";
import { Playfair_Display, Inter } from "next/font/google";
import { getSiteRestaurant, getSiteTheme, getSiteSettings } from "@/lib/site";
import { isLoyaltyEnabled } from "@/lib/loyalty-settings";
import { getContentDir } from "@/lib/content-dir";
import { themeCssVars } from "@/lib/theme";
import { SiteHeader } from "@/components/site-header";
import { GuestOrderTracker } from "@/components/cart/guest-order-tracker";
import { InstallPrompt } from "@/components/install-prompt";
import { OfflineBanner } from "@/components/offline-banner";
import { ServiceWorkerRegister } from "@/components/service-worker-register";
import "./globals.css";

const headingFont = Playfair_Display({
  variable: "--font-heading",
  subsets: ["latin", "cyrillic"],
});

const bodyFont = Inter({
  variable: "--font-body",
  subsets: ["latin", "cyrillic"],
});

export async function generateMetadata(): Promise<Metadata> {
  const restaurant = await getSiteRestaurant();
  let version = "1";
  try {
    const { readFile } = await import("node:fs/promises");
    const path = await import("node:path");
    const raw = await readFile(path.join(getContentDir(), "icons", "icons.json"), "utf-8");
    version = (JSON.parse(raw) as { version?: string }).version ?? "1";
  } catch {
    // до первой генерации иконок
  }

  return {
    title: restaurant.seo.title || restaurant.name,
    description: restaurant.seo.description,
    icons: {
      // Фавикон генерируется из лого ресторана (или буквы названия) — /api/site-icon.
      icon: [
        { url: `/api/site-icon?size=32&v=${version}`, type: "image/png", sizes: "32x32" },
        { url: `/api/site-icon?size=48&v=${version}`, type: "image/png", sizes: "48x48" },
      ],
      apple: `/content-asset/icons/apple-touch-icon.png?v=${version}`,
    },
  };
}

export default async function RootLayout({ children }: LayoutProps<"/">) {
  const theme = await getSiteTheme();
  const restaurant = await getSiteRestaurant();
  const settings = await getSiteSettings();
  const vars = themeCssVars(theme);
  const style = Object.entries(vars)
    .map(([key, value]) => `${key}: ${value}`)
    .join("; ");

  const bg = theme.background;
  // Фон витрины не применяется в админке (x-pathname ставит proxy)
  const pathname = (await headers()).get("x-pathname") ?? "";
  const showBg = bg?.enabled && bg.image && !pathname.startsWith("/admin");
  const bgStyle = showBg
    ? `html body { background-image: linear-gradient(rgba(0,0,0,${(bg.dimPercent / 100).toFixed(2)}), rgba(0,0,0,${(bg.dimPercent / 100).toFixed(2)})), url('/content-asset/${bg.image}'); background-size: cover; background-position: ${bg.position === "top" ? "center top" : bg.position === "bottom" ? "center bottom" : "center"}; background-attachment: fixed; }` +
      (bg.disableOnMobile
        ? ` @media (max-width: 768px) { html body { background-image: none; } }`
        : "")
    : "";

  return (
    <html
      lang="ru"
      className={`${headingFont.variable} ${bodyFont.variable} h-full antialiased`}
      data-preset={theme.preset}
    >
      <head>
        <Script id="admin-history-bridge" strategy="beforeInteractive">{`
          window.addEventListener('popstate', function (event) {
            window.dispatchEvent(new CustomEvent('fkuss-admin-before-popstate', { detail: event }));
          }, true);
        `}</Script>
        <style>{`:root { ${style} }${bgStyle}`}</style>
      </head>
      <body className="min-h-full flex flex-col">
        {runtimeEnv().ECO_TEST_MODE === "1" && <div role="note" className="bg-amber-100 px-3 py-2 text-center text-xs text-amber-950">Тестовая копия fkussEco. Оплата и уведомления работают в тестовом режиме.</div>}
        <SiteHeader />
        {children}
        <GuestOrderTracker restaurantPhone={restaurant.phone} loyaltyEnabled={isLoyaltyEnabled(settings)} />
        <InstallPrompt />
        <OfflineBanner />
        <ServiceWorkerRegister />
      </body>
    </html>
  );
}
