'use client';

import Image from 'next/image';
import { siteAssetUrl } from '@/shared/config/site-asset';
import { Icon } from '@/shared/ui/icon';
import storyFilm from './media/company-story.mp4?site-asset';
import mobileStoryFilm from './media/company-story-mobile.mp4?site-asset';
import storyStill from './media/company-story.webp?site-asset';
import mobileStoryStill from './media/company-story-mobile.webp?site-asset';
import { useAboutPlayback } from './about-playback';
import type { getAboutContent } from './content';
import { FilmPreview } from './film-preview';
import styles from './company-story.module.css';

type CompanyStoryProps = {
  copy: Pick<ReturnType<typeof getAboutContent>, 'storyTitle' | 'storyBody'>;
  address: string;
  stats: readonly { value: string; unit: string; label: string }[];
};

export function CompanyStory({ copy, address, stats }: CompanyStoryProps) {
  const { filmActive } = useAboutPlayback();

  return (
    <section className={styles.chapter} aria-labelledby="about-story-title" data-about-story>
      <div className={styles.scene}>
        <picture className={styles.backdrop}>
          <source media="(max-width: 760px)" srcSet={siteAssetUrl(mobileStoryStill)} />
          <Image
            src={siteAssetUrl(storyStill)}
            className={styles.poster}
            alt=""
            fill
            sizes="100vw"
            unoptimized
          />
        </picture>
        <FilmPreview
          src={siteAssetUrl(storyFilm)}
          mobileSrc={siteAssetUrl(mobileStoryFilm)}
          active={!filmActive}
        />
        <div className={styles.text}>
          <h2 id="about-story-title">{copy.storyTitle}</h2>
          <p>{copy.storyBody}</p>
          <address><Icon name="pin" size={16} />{address}</address>
        </div>
      </div>
      <dl className={styles.facts}>
        {stats.map(({ value, unit, label }) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}{unit && <small> {unit}</small>}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
