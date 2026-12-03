import Image from 'next/image';
import { getTranslations } from 'next-intl/server';
import type { Locale } from '@/i18n/routing';
import { siteConfig } from '@/shared/config/site';
import { siteAssetUrl } from '@/shared/config/site-asset';
import { Icon } from '@/shared/ui/icon';
import { NavigationLink } from '@/shared/ui/navigation-link';
import { AboutMotion } from './about-motion';
import { AboutPlaybackProvider } from './about-playback';
import { CompanyStory } from './company-story';
import { getAboutVideos } from './about-video-list';
import { CompanyFilm } from './company-film';
import { getAboutContent } from './content';
import styles from './about.module.css';
import showroomPhoto from './media/showroom-selection.webp?site-asset';
import inspectionPhoto from './media/on-site-inspection.webp?site-asset';
import registrationPhoto from './media/export-registration.webp?site-asset';

const journeyImages = [
  siteAssetUrl(showroomPhoto),
  siteAssetUrl(inspectionPhoto),
  siteAssetUrl(registrationPhoto),
] as const;

export async function AboutPage({ locale }: { locale: Locale }) {
  const copy = getAboutContent(locale);
  const videos = getAboutVideos(locale);
  const contacts = await getTranslations({ locale, namespace: 'Contacts' });
  const formatArea = new Intl.NumberFormat(locale);
  const stats = [
    { value: '23', unit: locale === 'zh' ? '年' : '', label: copy.marketExperience },
    { value: formatArea.format(30_000), unit: copy.squareMetres, label: copy.marketArea },
    { value: `${formatArea.format(50_000)}+`, unit: copy.squareMetres, label: copy.warehouseArea },
  ];

  return (
    <AboutMotion className={styles.page}>
      <AboutPlaybackProvider key={locale}>
        <CompanyFilm main={videos.main} shorts={videos.shorts} heading={siteConfig.name} copy={copy} />
        <CompanyStory copy={copy} address={contacts('addressValue')} stats={stats} />
      </AboutPlaybackProvider>

      <section id="about-journey" className={`${styles.wrap} ${styles.journey}`} aria-labelledby="about-journey-title">
        <header className={styles.journeyHeader}>
          <h2 id="about-journey-title">{copy.exportTitle}</h2>
          <p>{copy.journeyIntro}</p>
        </header>
        <ol className={styles.scenes} role="list">
          {copy.services.map(({ title, text, imageAlt }, index) => (
            <li key={title} className={styles.scene} data-about-reveal>
              <div className={styles.sceneMedia}>
                <Image
                  src={journeyImages[index]}
                  alt={imageAlt}
                  fill
                  sizes="(max-width: 760px) 90vw, (max-width: 1440px) 30vw, 440px"
                  className={styles.sceneImage}
                />
              </div>
              <div className={styles.sceneCopy}>
                <h3>{title}</h3>
                <p>{text}</p>
              </div>
            </li>
          ))}
        </ol>
      </section>

      <section className={`${styles.wrap} ${styles.contact}`} aria-labelledby="about-contact-title">
        <div>
          <h2 id="about-contact-title">{copy.contactTitle}</h2>
          <p>{copy.contactBody}</p>
        </div>
        <div className={styles.actions}>
          <a href="#contact-title" className={styles.primary}>
            {copy.contactAction}<Icon name="chevron" size={17} />
          </a>
          <NavigationLink href="/cars/#top" className={styles.secondary}>
            {copy.catalogAction}<Icon name="arrow" size={17} />
          </NavigationLink>
        </div>
      </section>
    </AboutMotion>
  );
}
