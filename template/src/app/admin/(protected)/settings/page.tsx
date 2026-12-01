import { runtimeEnv } from "@/lib/tenancy";
import { redirect } from "next/navigation";
import Link from "next/link";
import { getAdminActor } from "@/lib/admin-auth";
import { isPinUnlocked } from "@/lib/admin-pin";
import { contentAssetUrl, getSiteRestaurant, getSiteSettings, getSiteTheme, getSitePromos } from "@/lib/site";
import { readAdminSound, publicAdminSound } from "@/lib/admin-sound";
import { getPrisma } from "@/lib/db";
import { resolveSchedule } from "@/lib/hours";
import { createDefaultPrintMaterial, normalizePrintMaterialsSettings, withCanonicalQrUrl, type PrintBrand, type PrintMaterialsSettings } from "@/lib/print-materials";
import { RestaurantAdmin } from "../restaurant/restaurant-admin";
import { PromosAdmin } from "../promos/promos-admin";
import { GalleryAdmin } from "../gallery/gallery-admin";
import { BanquetsAdmin } from "../banquets/banquets-admin";
import { PagesAdmin } from "../pages/pages-admin";
import { SyncAdmin } from "../sync/sync-admin";
import { MagnetAdmin } from "../print-materials/magnet-admin";
import { magnetEditorData } from "@/lib/magnet-server";
import { PrintMaterialsAdmin } from "../print-materials/print-materials-admin";
import { DeliveryTabs } from "../delivery/delivery-tabs";
import { geocodeAddress } from "@/lib/delivery/geocoder";
import { GuestCabinetSettings } from "./guest-cabinet-settings";
import { SoundSettings } from "./sound-settings";
import { normalizeGuestCabinet } from "@/lib/guest-cabinet";
import { ThemeEditor } from "./sections/theme-editor";
import { DeliveryEditor } from "./sections/delivery-editor";
import { PreOrderEditor } from "./sections/preorder-editor";
import { TimezoneEditor } from "./sections/timezone-editor";
import { PaymentEditor, LoyaltyEditor, PricingEditor, BookingEditor } from "./sections/editors";
import { GuestContactEditor, NotifyChannelsEditor } from "./sections/guest-contact-editors";
import { TeamAdmin } from "../team/team-admin";
import { BillingView } from "../billing/billing-view";
import { fetchMyBilling } from "@/lib/platform";
import { readSettingsRev } from "@/lib/admin-settings-version";
import { readRestaurantSectionRev } from "@/lib/restaurant-settings-write";
import { SettingsRevProvider } from "./use-settings-save";
import { SettingsNavGuard } from "./nav-guard";
import { SectionPicker } from "./section-picker";
import { NavActiveScroller } from "./nav-active-scroller";
import { PinGate } from "./pin-gate";
import styles from "./settings-redesign.module.css";

export const dynamic = "force-dynamic";

const GROUPS: { group: string; items: { id: string; title: string }[] }[] = [
  { group: "Ресторан", items: [{ id: "restaurant", title: "Данные и контакты" }, { id: "hours", title: "Часы работы" }] },
  { group: "Заказы и брони", items: [{ id: "delivery", title: "Доставка и самовывоз" }, { id: "preorder", title: "Предзаказ" }, { id: "booking", title: "Бронирование" }, { id: "banquets", title: "Банкеты" }, { id: "payment", title: "Оплата" }] },
  { group: "Гости", items: [{ id: "cabinet", title: "Личный кабинет" }, { id: "loyalty", title: "Бонусы и лояльность" }, { id: "guest-contact", title: "Связь с гостем" }] },
  { group: "Меню", items: [{ id: "pricing", title: "Правила цен" }, { id: "sync", title: "Импорт из Яндекс.Еды" }] },
  { group: "Уведомления", items: [{ id: "notify", title: "Каналы и звук" }] },
  { group: "Сайт и продвижение", items: [{ id: "theme", title: "Оформление" }, { id: "pages", title: "Страницы" }, { id: "gallery", title: "Фотографии" }, { id: "promos", title: "Акции" }, { id: "print", title: "Печатные материалы" }] },
  { group: "Доступ и подписка", items: [{ id: "team", title: "Сотрудники" }, { id: "billing", title: "Подписка" }] },
];
const VALID = new Set(GROUPS.flatMap((g) => g.items.map((i) => i.id)));
// Старые ссылки: «Звук» слит в «Каналы и звук», «Оплата и бонусы» разделена.
const SECTION_ALIASES: Record<string, string> = { sound: "notify" };

/* Серверные обёртки секций: данные грузятся только для активной секции. */
async function SectionRestaurant({ focus }: { focus?: "contacts" | "hours" }) {
  const restaurant = await getSiteRestaurant();
  const hours = focus === "hours";
  return <div className={styles.legacyCard}>
    <h2>{hours ? "Часы работы" : "Данные и контакты"}</h2>
    <p className={styles.editorHint}>{hours ? "Расписание ресторана по дням недели и особые дни." : "Как гости узнают ресторан: название, способы связи, адрес и логотип."}</p>
    <RestaurantAdmin key={hours ? "hours" : "contacts"} initial={{
      name: restaurant.name, phone: restaurant.phone, email: restaurant.email,
      address: restaurant.address, socials: restaurant.socials, schedule: resolveSchedule(restaurant),
    }} logoUrl={restaurant.logo ? contentAssetUrl(restaurant.logo) : ""} focus={hours ? "hours" : "contacts"}
      initialRevision={readRestaurantSectionRev(restaurant, hours ? "hours" : "contacts")} />
  </div>;
}

async function SectionPromos() {
  const promos = await getPrisma().promo.findMany({ orderBy: { position: "asc" } });
  return <div className={styles.legacyCard}><h2>Акции</h2><p className={styles.editorHint}>Тексты действующих предложений</p><PromosAdmin promos={promos} /></div>;
}

async function SectionGallery() {
  const images = await getPrisma().galleryImage.findMany({ orderBy: { position: "asc" } });
  return <div className={styles.legacyCard}><h2>Фотографии</h2><p className={styles.editorHint}>Фото текущего ресторана</p><GalleryAdmin images={images} /></div>;
}

async function SectionBanquets({ settings }: { settings: Awaited<ReturnType<typeof getSiteSettings>> }) {
  const halls = await getPrisma().banquetHall.findMany({ orderBy: { position: "asc" } });
  return <div className={styles.legacyCard}><h2>Банкеты</h2><p className={styles.editorHint}>Описание раздела и залы</p><BanquetsAdmin settings={(settings as { banquets?: Record<string, unknown> }).banquets ?? {}} halls={halls} /></div>;
}

async function SectionPages() {
  const pages = await getPrisma().page.findMany();
  return <div className={styles.legacyCard}><h2>Страницы</h2><p className={styles.editorHint}>Тексты страниц ресторана</p><PagesAdmin pages={pages} /></div>;
}

async function SectionSync({ settings }: { settings: Awaited<ReturnType<typeof getSiteSettings>> }) {
  const syncState = await getPrisma().settings.findUnique({ where: { key: "syncState" } });
  const menuGroups = await getPrisma().menuGroup.findMany({ orderBy: { position: "asc" } });
  return <div className={styles.legacyCard}><h2>Импорт из Яндекс.Еды</h2><p className={styles.editorHint}>Источники меню и расписание обновлений</p>
    <SyncAdmin settings={settings} syncState={(syncState?.value ?? {}) as Record<string, unknown>} menus={menuGroups.map((m) => ({ id: m.id, name: m.name }))} /></div>;
}

async function SectionTeam() {
  const rows = await getPrisma().adminUser.findMany({ orderBy: { createdAt: "asc" },
    select: { id: true, login: true, name: true, role: true, active: true, updatedAt: true,
      // Устройства с включёнными уведомлениями: владелец видит и отзывает потерянные
      pushSubscriptions: { where: { revokedAt: null }, orderBy: { lastSeenAt: "desc" },
        select: { id: true, userAgent: true, lastSeenAt: true, createdAt: true } } } });
  const users = rows.map(({ pushSubscriptions, ...user }) => ({ ...user, devices: pushSubscriptions }));
  return <div className={styles.legacyCard}><h2>Сотрудники</h2><p className={styles.editorHint}>Личные учётные записи и права в админке этого ресторана.</p>
    <TeamAdmin users={users} /></div>;
}

async function SectionBilling() {
  const billing = await fetchMyBilling();
  return <div className={styles.legacyCard}><h2>Подписка</h2><p className={styles.editorHint}>Баланс и тариф ресторана.</p>
    <BillingView billing={billing} /></div>;
}

async function SectionPrint() {
  const prisma = getPrisma();
  const [restaurant, settings, theme, printStored] = await Promise.all([
    getSiteRestaurant(), getSiteSettings(), getSiteTheme(),
    prisma.settings.findUnique({ where: { key: "printMaterials" } }),
  ]);
  const defaults: PrintMaterialsSettings = {
    card: createDefaultPrintMaterial("card", { canonical: settings.domains.canonical, accent: theme.accent }),
    magnet: createDefaultPrintMaterial("magnet", { canonical: settings.domains.canonical, accent: theme.accent }),
  };
  const normalized = normalizePrintMaterialsSettings(printStored?.value, defaults);
  const printSettings: PrintMaterialsSettings = {
    card: withCanonicalQrUrl(normalized.card, settings.domains.canonical),
    magnet: withCanonicalQrUrl(normalized.magnet, settings.domains.canonical),
  };
  const magnetData = await magnetEditorData();
  const brand: PrintBrand = { name: restaurant.name, phone: restaurant.phone, address: restaurant.address, logoUrl: restaurant.logo ? contentAssetUrl(restaurant.logo) : "" };
  return <div className={styles.legacyCard}><h2>Печатные материалы</h2><p className={styles.editorHint}>Визитка и магнит с QR-ссылкой</p>
    <PrintMaterialsAdmin initialSettings={printSettings} brand={brand} restaurantSlug={restaurant.slug} hasLegacyMagnet={!!(printStored?.value as Record<string, unknown> | null)?.magnet} magnetEditor={<MagnetAdmin data={magnetData} />} /></div>;
}

async function SectionDeliveryZones({ settings }: { settings: Awaited<ReturnType<typeof getSiteSettings>> }) {
  const prisma = getPrisma();
  const [options, restaurant] = await Promise.all([
    prisma.deliveryOption.findMany({ orderBy: { position: "asc" } }),
    getSiteRestaurant(),
  ]);
  // Центр карты — геокодинг адреса ресторана (см. /admin/delivery).
  let restaurantCenter: { lat: number; lng: number } | null = null;
  if (restaurant.address.trim()) {
    const geo = await geocodeAddress(restaurant.address);
    if (geo.ok) restaurantCenter = { lat: geo.point.lat, lng: geo.point.lng };
  }
  return <div className={styles.editorCard}>
    <h2 className={styles.editorTitle}>Зоны и условия доставки</h2>
    <p className={styles.editorHint}>Geo-режим: полигональные зоны на карте с тарифами. Работает при наличии ключей Яндекс.Карт в среде сайта.</p>
    <DeliveryTabs options={options} settings={settings} restaurantCenter={restaurantCenter} ymapsKey={runtimeEnv().YANDEX_MAPS_API_KEY ?? ""} />
  </div>;
}

export default async function AdminSettingsPage({ searchParams }: { searchParams: Promise<{ section?: string }> }) {
  const actor = await getAdminActor();
  if (!actor) redirect("/admin/login");

  // Сотрудник без PIN-unlock видит экран ввода PIN вместо настроек.
  const unlocked = actor.role === "owner" || (await isPinUnlocked(actor.id));
  if (!unlocked) return <PinGate />;

  const { section } = await searchParams;
  const requested = section ? (SECTION_ALIASES[section] ?? section) : section;
  const active = requested && VALID.has(requested) ? requested : "restaurant";
  const [settings, theme, sound, rawSettings] = await Promise.all([getSiteSettings(), getSiteTheme(), readAdminSound(getPrisma()), getPrisma().settings.findUnique({ where: { key: "settings" } })]);
  const settingsRev = readSettingsRev(rawSettings?.value ?? null);

  const editor = (() => {
    switch (active) {
      case "restaurant":
        return <SectionRestaurant focus="contacts" />;
      case "hours":
        return <><SectionRestaurant focus="hours" /><TimezoneEditor settings={settings} /></>;
      case "theme": return <ThemeEditor theme={theme} />;
      case "pages": return <SectionPages />;
      case "gallery": return <SectionGallery />;
      case "promos": return <SectionPromos />;
      case "banquets": return <SectionBanquets settings={settings} />;
      case "print": return <SectionPrint />;
      case "delivery": return <><DeliveryEditor settings={settings} /><SectionDeliveryZones settings={settings} /></>;
      case "preorder": return <PreOrderEditor settings={settings} />;
      case "payment": return <PaymentEditor settings={settings} />;
      case "loyalty": return <LoyaltyEditor settings={settings} />;
      case "booking": return <BookingEditor settings={settings} />;
      case "pricing": return <PricingEditor settings={settings} theme={theme} />;
      case "sync": return <SectionSync settings={settings} />;
      case "guest-contact": return <GuestContactEditor settings={settings} />;
      case "notify":
        return <><NotifyChannelsEditor settings={settings} /><div className={styles.editorCard}><SoundSettings initial={publicAdminSound(sound)} /></div></>;
      case "cabinet":
        return <div className={styles.editorCard}><GuestCabinetSettings initial={normalizeGuestCabinet(settings)} /></div>;
      case "team": return <SectionTeam />;
      case "billing": return <SectionBilling />;
      default: return <SectionRestaurant />;
    }
  })();

  return (
    <SettingsRevProvider rev={settingsRev}>
      <div className={styles.layout}>
        <SectionPicker groups={GROUPS} active={active} />
        <SettingsNavGuard>
          <nav className={styles.sectionsCol} aria-label="Разделы настроек">
            <NavActiveScroller active={active} />
        {GROUPS.map((g) => (
          <div key={g.group} className={styles.groupBlock}>
            <p className={styles.groupLabel}>{g.group}</p>
            {g.items.map((item) => (
              <Link key={item.id} href={`/admin/settings?section=${item.id}`}
                className={`${styles.sectionLink} ${active === item.id ? styles.current : ""}`}
                aria-current={active === item.id ? "page" : undefined}>
                {item.title}
              </Link>
            ))}
          </div>
        ))}
        </nav>
        </SettingsNavGuard>
      <div className={styles.editor}>{editor}</div>
      </div>
    </SettingsRevProvider>
  );
}
