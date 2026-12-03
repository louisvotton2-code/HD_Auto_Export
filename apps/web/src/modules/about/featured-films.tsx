'use client';

import { useEffect, useId, useRef, useState, type MouseEvent } from 'react';
import { flushSync } from 'react-dom';
import { useTranslations } from 'next-intl';
import { siteConfig } from '@/shared/config/site';
import { siteAssetUrl } from '@/shared/config/site-asset';
import { Icon } from '@/shared/ui/icon';
import { SocialIcon } from '@/shared/ui/social-icon';
import type { AboutVideo } from './about-video-list';
import type { getAboutContent } from './content';
import styles from './featured-films.module.css';
import showroomPhoto from './media/showroom-selection.webp?site-asset';

export type FeaturedFilmCopy = Pick<ReturnType<typeof getAboutContent>,
  'clipsTitle' | 'moreVideos' | 'watchClip' | 'previousClips' | 'nextClips' | 'closeClip' | 'videoUnavailable'>;

const videoPlatforms = ['instagram', 'facebook', 'tiktok'] as const;

function MoreVideosCard({ title }: { title: string }) {
  const t = useTranslations('Contacts');
  return (
    <li className={styles.socialCard}>
      <img src={siteAssetUrl(showroomPhoto)} className={styles.socialCover}
        alt="" width={1120} height={630} decoding="async" loading="lazy" />
      <h3>{title}</h3>
      <div className={styles.channels}>
        {videoPlatforms.map(platform => (
          <a key={platform} href={siteConfig.contacts[platform].href} target="_blank"
            rel="noopener noreferrer" data-platform={platform}>
            <span className={styles.channelIcon}><SocialIcon platform={platform} size={20} /></span>
            <span className={styles.channelName}>
              {t(platform)}
              <small dir="ltr">{siteConfig.contacts[platform].display}</small>
            </span>
            <Icon name="diagonal" size={16} className={styles.outbound} />
          </a>
        ))}
      </div>
    </li>
  );
}

export function formatFilmDuration(seconds: number) {
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

export function FeaturedFilms({ films, copy, onOpenChange }: {
  films: readonly AboutVideo[];
  copy: FeaturedFilmCopy;
  onOpenChange: (open: boolean) => void;
}) {
  const track = useRef<HTMLUListElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const trigger = useRef<HTMLAnchorElement>(null);
  const id = useId();
  const [activeFilm, setActiveFilm] = useState<AboutVideo | null>(null);
  const [selectedPoster, setSelectedPoster] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [edges, setEdges] = useState({ start: true, end: false });

  useEffect(() => {
    const list = track.current;
    if (!list) return;
    function measure() {
      if (!list) return;
      const start = list.scrollLeft <= 2;
      const end = list.scrollWidth - list.clientWidth - list.scrollLeft <= 2;
      setEdges(previous => previous.start === start && previous.end === end ? previous : { start, end });
    }
    measure();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    if (observer) observer.observe(list);
    else window.addEventListener('resize', measure);
    list.addEventListener('scroll', measure, { passive: true });
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      list.removeEventListener('scroll', measure);
    };
  }, [films.length]);

  function pageShelf(direction: 1 | -1) {
    const list = track.current;
    if (!list || list.children.length < 2) return;
    const stride = list.children[1].getBoundingClientRect().left - list.children[0].getBoundingClientRect().left;
    const cards = Math.max(1, Math.floor((list.clientWidth + 1) / stride));
    const page = Math.round(list.scrollLeft / stride) + cards * direction;
    list.scrollTo({ left: page * stride, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  }

  function openFilm(event: MouseEvent<HTMLAnchorElement>, film: AboutVideo) {
    const modal = dialog.current;
    const player = video.current;
    if (!player || !modal?.showModal || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    if (modal.open) return;
    trigger.current = event.currentTarget;
    const selectedCover = event.currentTarget.querySelector('img')?.currentSrc || film.coverUrl;
    flushSync(() => {
      setActiveFilm(film);
      setSelectedPoster(selectedCover);
      setFailed(false);
      onOpenChange(true);
    });
    modal.showModal();
    player.src = film.videoUrl;
    // Keep playback inside the original tap for browsers with gesture-gated audio.
    void player.play().catch(() => { /* Native controls remain available to start playback. */ });
  }

  function closeFilm() {
    const player = video.current;
    if (player) {
      player.pause();
      player.removeAttribute('src');
      player.load();
    }
    setActiveFilm(null);
    setSelectedPoster(undefined);
    onOpenChange(false);
    trigger.current?.focus({ preventScroll: true });
    trigger.current = null;
  }

  if (!films.length) return null;

  return (
    <section id="about-featured" className={styles.shelf} aria-labelledby={`${id}-title`}>
      <header className={styles.heading}>
        <h2 id={`${id}-title`}>{copy.clipsTitle}</h2>
      </header>
      <div className={styles.rail}>
        <ul ref={track} id={`${id}-list`} className={styles.track} role="list">
          {films.map(film => (
            <li key={film.id}>
              <a href={film.videoUrl} aria-haspopup="dialog" className={styles.card}
                aria-labelledby={`${id}-${film.id}-watch ${id}-${film.id}-title ${id}-${film.id}-time`}
                aria-describedby={film.description ? `${id}-${film.id}-description` : undefined}
                onClick={event => openFilm(event, film)}>
                <img
                  className={styles.cover}
                  src={film.coverUrl}
                  srcSet={film.coverSmallUrl ? `${film.coverSmallUrl} 400w, ${film.coverUrl} 720w` : undefined}
                  sizes="(max-width: 767px) calc(100vw - 66px), (max-width: 991px) calc((100vw - 114px) / 2), (max-width: 1199px) calc((100vw - 160px) / 3), calc((100vw - 208px) / 4)"
                  alt="" width={720} height={864} loading="lazy" decoding="async"
                />
                <span className={styles.caption}>
                  <span className={styles.title} id={`${id}-${film.id}-title`}>{film.title}</span>
                  {film.description && <span className={styles.blurb} id={`${id}-${film.id}-description`}>{film.description}</span>}
                </span>
                <span className={styles.meta}>
                  <span className={styles.watch} id={`${id}-${film.id}-watch`}>{copy.watchClip}</span>
                  <time id={`${id}-${film.id}-time`} dateTime={`PT${film.durationSeconds}S`}>{formatFilmDuration(film.durationSeconds)}</time>
                </span>
              </a>
            </li>
          ))}
          <MoreVideosCard title={copy.moreVideos} />
        </ul>
        {!(edges.start && edges.end) && (
          <div className={styles.controls}>
            <button type="button" aria-label={copy.previousClips} aria-controls={`${id}-list`}
              aria-disabled={edges.start} onClick={() => { if (!edges.start) pageShelf(-1); }}>
              <Icon name="chevron" size={18} />
            </button>
            <button type="button" aria-label={copy.nextClips} aria-controls={`${id}-list`}
              aria-disabled={edges.end} onClick={() => { if (!edges.end) pageShelf(1); }}>
              <Icon name="chevron" size={18} />
            </button>
          </div>
        )}
      </div>
      <dialog ref={dialog} className={styles.dialog} aria-labelledby={`${id}-selected`}
        data-about-player="featured" onClose={closeFilm}>
        <header>
          <h2 id={`${id}-selected`}>{activeFilm?.title || copy.clipsTitle}</h2>
          <button type="button" aria-label={copy.closeClip} autoFocus onClick={() => dialog.current?.close()}>
            <Icon name="close" size={22} />
          </button>
        </header>
        <video ref={video} aria-label={activeFilm?.title} poster={selectedPoster} controls preload="none" playsInline
          onError={() => { if (video.current?.hasAttribute('src')) setFailed(true); }} />
        {failed && <p role="status">{copy.videoUnavailable}</p>}
      </dialog>
    </section>
  );
}
