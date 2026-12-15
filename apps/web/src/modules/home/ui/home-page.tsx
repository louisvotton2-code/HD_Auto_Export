'use client';

import { BrandMarquee } from './brand-marquee';
import { useEffect, useRef, useState } from 'react';
import type { Locale } from '@/i18n/routing';
import type { PublicHomeSection, PublicVehicleFilters } from '@hd/contracts/public';
import {
  PublicCatalogLink,
  publicVehicleCover,
  publicVehicleMessages,
  usePublicFreshness,
  FavoriteVehicleButton,
  VehiclePhoto,
  VehiclePhotoStamps,
  VehicleRateAttribution,
  VehiclePriceValues,
} from '@/modules/vehicles';
import { NavigationLink as Link } from '@/shared/ui/navigation-link';
import { DestinationCalculatorLink } from '@/shared/ui/destination-calculator-link';
import { Icon } from '@/shared/ui/icon';
import { SocialIcon } from '@/shared/ui/social-icon';
import { publicVehicleReference } from '@/shared/lib/public-vehicle-reference';
import { buildPublicVehicleContactLinks } from '@/shared/lib/vehicle-contact';
import { publicVehicleTitle } from '@/shared/lib/public-vehicle-title';
import { HomeHero } from './home-hero';
import { HomeSections } from './home-sections';
import { usePointerTilt } from '@/shared/ui/use-pointer-tilt';
import styles from './home.module.css';
import type { HomeModel } from '../types';
import { homeContent } from '../content/home-content';

function VehicleRail({
  section,
  locale,
}: {
  section: PublicHomeSection;
  locale: Locale;
}) {
  const rail = useRef<HTMLDivElement>(null);
  const [interacting, setInteracting] = useState(false);
  const pointerTilt = usePointerTilt(section.vehicles);
  const t = homeContent[locale];
  const vehicleCopy = publicVehicleMessages(locale);
  const { id, title, vehicles } = section;
  const trusted = usePublicFreshness() === 'fresh';
  const advance = (direction: number) => {
    const node = rail.current;
    if (!node) return;
    const width = node.firstElementChild?.getBoundingClientRect().width ?? node.clientWidth;
    const max = node.scrollWidth - node.clientWidth,
      target = node.scrollLeft + direction * (width + 20);
    node.scrollTo({
      left: target > max + 5 ? 0 : target < -5 ? max : target,
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    });
  };
  useEffect(() => {
    const node = rail.current;
    if (!node || interacting || matchMedia('(prefers-reduced-motion: reduce)').matches)
      return;
    let visible = false;
    const observer = new IntersectionObserver(
      ([entry]) => {
        visible = entry.isIntersecting;
      },
      { threshold: 0.3 },
    );
    observer.observe(node);
    const timer = window.setInterval(() => {
      if (visible && !document.hidden && !matchMedia('(prefers-reduced-motion: reduce)').matches)
        advance(1);
    }, 3000);
    return () => {
      observer.disconnect();
      clearInterval(timer);
    };
  }, [interacting, vehicles.length]);
  return (
    <section className={styles.brandSection} data-home-section={`vehicles-${id}`}>
      <div className={styles.sectionHead}>
        <h2>{title}</h2>
        {vehicles.length > 1 && (
          <div className={styles.railControls}>
            <button
              type="button"
              onClick={() => advance(-1)}
              aria-label={`${title} — ${t.previous}`}
            >
              <Icon name="chevron-left" size={20} />
            </button>
            <button type="button" onClick={() => advance(1)} aria-label={`${title} — ${t.next}`}>
              <Icon name="chevron-right" size={20} />
            </button>
          </div>
        )}
      </div>
      <div
        className={styles.vehicleRail}
        ref={rail}
        tabIndex={0}
        aria-label={`${title} — ${t.catalog}`}
        onMouseEnter={() => setInteracting(true)}
        onMouseLeave={() => setInteracting(false)}
        onFocusCapture={() => setInteracting(true)}
        onBlurCapture={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) setInteracting(false);
        }}
        onTouchStart={() => setInteracting(true)}
        onTouchEnd={() => setInteracting(false)}
        onTouchCancel={() => setInteracting(false)}
      >
        {vehicles.map((v) => {
          const links = buildPublicVehicleContactLinks(v, locale);
          const analyticsVehicle = v.source.kind === 'demo' ? undefined : v.id;
          const image = publicVehicleCover(v);
          const { text: name, lang } = publicVehicleTitle(v, locale);
          return (
            <div className={styles.vehicleSlot} key={v.id}>
              <article
                className={styles.vehicleCard}
                data-public-vehicle={v.id}
                data-pointer-tilt
                {...pointerTilt}
              >
                <div className={styles.cardLight} aria-hidden="true" />
                <div className={styles.vehicleImage}>
                  <PublicCatalogLink locale={locale} href={v.detailPath} data-analytics-vehicle={analyticsVehicle} tabIndex={-1} aria-hidden="true">
                    <VehiclePhoto image={image} locale={locale} alt={image?.alt || name} layout="rail" />
                  </PublicCatalogLink>
                  <FavoriteVehicleButton
                    className={styles.save}
                    vehicleId={v.id}
                    title={name}
                    locale={locale}
                  />
                  {v.facts.modelYear !== null && (
                    <span className={styles.year}>
                      {vehicleCopy.yearLabel} {v.facts.modelYear}
                    </span>
                  )}
                  <VehiclePhotoStamps vehicle={v} locale={locale} />
                </div>
                <div className={styles.vehicleBody}>
                  <h3 lang={lang} title={name}>{name}</h3>
                  <p className={styles.make}>{v.facts.make?.name ?? vehicleCopy.unknown}</p>
                  <p className={styles.stockCode}>
                    {vehicleCopy.stockCodeLabel}: {publicVehicleReference(v).code}
                  </p>
                  <div className={styles.specs}>
                    <span>
                      {vehicleCopy.mileageLabel}:{' '}
                      {v.facts.mileageKm === null
                        ? vehicleCopy.unknown
                        : `${v.facts.mileageKm.toLocaleString(locale)} ${vehicleCopy.km}`}
                    </span>
                    <span>{vehicleCopy.powertrains[v.facts.powertrain]}</span>
                  </div>
                  <div className={styles.price}>
                    {v.price.kind !== 'on_request' && (
                      <span>{vehicleCopy.priceLabels[v.price.kind]}</span>
                    )}
                    <VehiclePriceValues vehicle={v} locale={locale} />
                  </div>
                  <div className={styles.cardContact} data-vehicle-contacts={v.id}
                    data-analytics-demo={v.source.kind === 'demo' || undefined}>
                    <a
                      href={trusted ? links.telegram : undefined}
                      data-analytics-contact={trusted ? 'telegram' : undefined}
                      data-analytics-contact-vehicle={trusted ? analyticsVehicle : undefined}
                      aria-disabled={!trusted || undefined}
                      tabIndex={trusted ? undefined : -1}
                      aria-label={`${vehicleCopy.contactTelegram} — ${name}`}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <SocialIcon platform="telegram" size={20} />
                    </a>
                    <a
                      href={trusted ? links.whatsapp : undefined}
                      data-analytics-contact={trusted ? 'whatsapp' : undefined}
                      data-analytics-contact-vehicle={trusted ? analyticsVehicle : undefined}
                      aria-disabled={!trusted || undefined}
                      tabIndex={trusted ? undefined : -1}
                      aria-label={`${vehicleCopy.contactWhatsapp} — ${name}`}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <SocialIcon platform="whatsapp" size={20} />
                    </a>
                    <PublicCatalogLink locale={locale} className={styles.details} href={v.detailPath} data-analytics-vehicle={analyticsVehicle}>
                      {t.details}
                      <Icon name="arrow" size={14} />
                    </PublicCatalogLink>
                  </div>
                </div>
              </article>
            </div>
          );
        })}
      </div>
      <VehicleRateAttribution vehicles={vehicles} locale={locale} />
    </section>
  );
}
export function HomePage({
  locale,
  sections,
  catalogFilters = null,
  catalogModels = [],
  catalogTotal,
  unavailable = false,
  retryAfter = 0,
  onRetry,
}: {
  locale: Locale;
  sections: PublicHomeSection[];
  catalogFilters?: PublicVehicleFilters['data'] | null;
  catalogModels?: PublicVehicleFilters['data']['models'];
  catalogTotal: number | null;
  unavailable?: boolean;
  retryAfter?: number;
  onRetry?: () => void;
}) {
  const t = homeContent[locale];
  const visibleSections = unavailable
    ? []
    : sections.filter((section) => section.vehicles.length > 0);
  const brands =
    catalogFilters?.makes.filter((make) => make.count > 0).map((make) => make.name) ?? [];
  const featuredVehicles = visibleSections.flatMap((section) => section.vehicles);
  const models: HomeModel[] = catalogModels
    .filter((model) => model.count >= 100)
    .flatMap((model) => {
      const representative = featuredVehicles.find(
        (vehicle) =>
          vehicle.facts.make?.id === model.makeId &&
          vehicle.facts.model?.id === model.id &&
          vehicle.images.length > 0,
      );
      if (!representative) return [];
      const image = publicVehicleCover(representative);
      if (!image) return [];
      return [
        {
          name: model.name,
          brand: catalogFilters?.makes.find((make) => make.id === model.makeId)?.name
            ?? representative.facts.make?.name ?? '',
          count: model.count,
          href: `/${locale}/cars/?${new URLSearchParams({ make: model.makeId, model: model.id }).toString()}`,
          image: {
            ...image,
            alt: image.alt || publicVehicleTitle(representative, locale).text,
          },
        },
      ];
    });
  return (
    <main id="main" className={styles.home} data-testid="home-page">
      <HomeHero locale={locale} catalogTotal={catalogTotal}>
        <section className={styles.shortcuts} id="home-shortcuts" data-home-section="shortcuts">
          <Link href="/cars/" className={`${styles.shortcut} ${styles.catalogShortcut}`}>
            <Icon name="car" size={30} />
            <strong>{t.shortcuts[0]}</strong>
            <span className={styles.shortcutNote}>{t.shortcutNotes[0]}</span>
            <Icon name="arrow" size={16} className={styles.shortcutArrow} />
          </Link>
          <Link href="/parts/" className={styles.shortcut}>
            <Icon name="box" size={30} />
            <strong>{t.shortcuts[1]}</strong>
            <span className={styles.shortcutNote}>{t.shortcutNotes[1]}</span>
            <Icon name="arrow" size={16} className={styles.shortcutArrow} />
          </Link>
          <DestinationCalculatorLink className={styles.shortcut}>
            <Icon name="calculator" size={30} />
            <strong>{t.shortcuts[2]}</strong>
            <span className={styles.shortcutNote}>{t.shortcutNotes[2]}</span>
            <Icon name="arrow" size={16} className={styles.shortcutArrow} />
          </DestinationCalculatorLink>
        </section>
      </HomeHero>
      <div id="home-vehicles">
        {visibleSections.map((section) => (
          <VehicleRail key={section.id} section={section} locale={locale} />
        ))}
        {(unavailable || visibleSections.length === 0) && (
          <section
            className={styles.catalogState}
            data-testid={unavailable ? 'home-catalog-error' : 'home-catalog-empty'}
            aria-live="polite"
          >
            <Icon name={unavailable ? 'refresh' : 'car'} size={32} />
            <h2>{unavailable ? t.catalogUnavailable : t.catalogEmpty}</h2>
            <p>{unavailable ? t.catalogUnavailableBody : t.catalogEmptyBody}</p>
            {unavailable ? (
              <>
                <a
                  href={retryAfter > 0 ? undefined : `/${locale}/`}
                  aria-disabled={retryAfter > 0 || undefined}
                  onClick={(event) => {
                    if (retryAfter > 0 || onRetry) event.preventDefault();
                    if (retryAfter <= 0) onRetry?.();
                  }}
                >
                  {t.retry}
                </a>
              </>
            ) : (
              <Link href="/cars/">{t.catalog}</Link>
            )}
          </section>
        )}
      </div>
      <BrandMarquee brands={brands} />
      <HomeSections locale={locale} models={models} />
    </main>
  );
}
