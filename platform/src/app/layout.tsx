import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Fkuss — кабинет владельца",
  description: "Управление ресторанными сайтами Fkuss",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="ru" className="h-full antialiased">
      <body className="min-h-full flex flex-col">
        {process.env.ECO_TEST_MODE === "1" && <div role="note" className="bg-amber-100 px-3 py-2 text-center text-xs text-amber-950">fkussEco: тестовая копия. Реальные платежи и автоматические списания отключены.</div>}
        {children}
      </body>
    </html>
  );
}
