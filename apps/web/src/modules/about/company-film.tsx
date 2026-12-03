'use client';

import Image from 'next/image';
import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Icon } from '@/shared/ui/icon';
import type { AboutVideo } from './about-video-list';
import type { getAboutContent } from './content';
import { FilmPreview } from './film-preview';
import { useAboutPlayback } from './about-playback';
import { FeaturedFilms, formatFilmDuration, type FeaturedFilmCopy } from './featured-films';
import styles from './about.module.css';

const filmStartTimeoutMs = 15_000;
const frameFallbackMs = 160;

function releaseFilm(player: HTMLVideoElement) {
  player.pause();
  player.removeAttribute('src');
  player.load();
}

type Playback = 'cover' | 'loading' | 'playing' | 'failed';

type FilmCopy = FeaturedFilmCopy & Pick<ReturnType<typeof getAboutContent>,
  'playFilm' | 'loadingFilm' | 'videoUnavailable'>;

type CompanyFilmProps = {
  main: AboutVideo & { mobileCoverUrl: string; previewUrl: string; mobilePreviewUrl: string };
  shorts: readonly AboutVideo[];
  heading: string;
  copy: FilmCopy;
};

export function CompanyFilm({ main, shorts, heading, copy }: CompanyFilmProps) {
  const stage = useRef<HTMLDivElement>(null);
  const mainVideo = useRef<HTMLVideoElement>(null);
  const mainButton = useRef<HTMLButtonElement>(null);
  const restorePlayFocus = useRef(false);
  const deadline = useRef<number>(undefined);
  const { setFilmActive } = useAboutPlayback();
  const [playback, setPlayback] = useState<Playback>('cover');
  const [clipOpen, setClipOpen] = useState(false);
  const [mainRunning, setMainRunning] = useState(false);
  const [floating, setFloating] = useState(false);
  const playing = playback === 'playing';
  const loading = playback === 'loading';
  const open = playing || loading;

  useEffect(() => {
    setFilmActive(loading || mainRunning || clipOpen);
  }, [loading, mainRunning, clipOpen, setFilmActive]);

  useEffect(() => {
    const player = mainVideo.current;
    return () => {
      window.clearTimeout(deadline.current);
      deadline.current = undefined;
      if (player?.hasAttribute('src')) releaseFilm(player);
    };
  }, []);

  useEffect(() => {
    if (!open || !stage.current || !('IntersectionObserver' in window)) return;
    const observer = new IntersectionObserver(([entry]) => {
      setFloating(entry.boundingClientRect.top < 0 && entry.intersectionRatio <= .4);
    }, { threshold: .4 });
    observer.observe(stage.current);
    return () => observer.disconnect();
  }, [open]);

  useEffect(() => {
    if (playback !== 'cover' || !restorePlayFocus.current) return;
    restorePlayFocus.current = false;
    mainButton.current?.focus({ preventScroll: true });
  }, [playback]);

  function resetMain(next: 'cover' | 'failed') {
    const player = mainVideo.current;
    if (!player?.hasAttribute('src')) return;
    window.clearTimeout(deadline.current);
    deadline.current = undefined;
    releaseFilm(player);
    setMainRunning(false);
    setFloating(false);
    setPlayback(next);
  }

  function closeMain() {
    restorePlayFocus.current = true;
    resetMain('cover');
  }

  function playMain() {
    const player = mainVideo.current;
    if (!player || player.hasAttribute('src')) return;
    // Show the pending state before assigning src while keeping playback in this gesture.
    flushSync(() => setPlayback('loading'));
    const attempt = window.setTimeout(() => resetMain('failed'), filmStartTimeoutMs);
    deadline.current = attempt;
    player.src = main.videoUrl;
    // Run inside the click to preserve Safari's transient playback activation.
    void player.play().catch((error: unknown) => {
      if (deadline.current !== attempt || (error instanceof DOMException && error.name === 'AbortError')) return;
      resetMain('failed');
    });
  }

  function showMainFrame() {
    const player = mainVideo.current;
    const attempt = deadline.current;
    if (!loading || !player || attempt === undefined) return;

    function reveal() {
      if (deadline.current !== attempt) return;
      window.clearTimeout(attempt);
      deadline.current = undefined;
      if (document.activeElement === mainButton.current) player?.focus({ preventScroll: true });
      setPlayback('playing');
    }

    if (typeof player.requestVideoFrameCallback === 'function') {
      const frame = player.requestVideoFrameCallback(reveal);
      // Some browsers defer compositor callbacks while a video is visually hidden.
      window.setTimeout(() => {
        player.cancelVideoFrameCallback(frame);
        reveal();
      }, frameFallbackMs);
    } else reveal();
  }

  function handleClipChange(open: boolean) {
    if (open) {
      if (loading) resetMain('cover');
      else mainVideo.current?.pause();
    }
    setClipOpen(open);
  }

  return (
    <>
      <section id="about-film" className={styles.hero} aria-labelledby="about-title" data-about-hero>
        <figure className={styles.film}>
          <div
            className={styles.mainPlayer}
            data-open={open}
            data-ready={playing}
            data-floating={open && floating}
            hidden={clipOpen}
            inert={!open || clipOpen}
            onKeyDown={event => {
              if (event.key === 'Escape' && !document.fullscreenElement) closeMain();
            }}
          >
            <video
              ref={mainVideo}
              className={styles.mainVideo}
              aria-label={main.title}
              preload="none"
              controls={playing}
              playsInline
              tabIndex={playing ? 0 : -1}
              onPlay={() => setMainRunning(true)}
              onPlaying={showMainFrame}
              onPause={() => setMainRunning(false)}
              onEnded={() => setMainRunning(false)}
              onError={() => resetMain('failed')}
            />
            {open && (
              <div className={styles.playerBar}>
                <span>{loading && floating ? copy.loadingFilm : main.title}</span>
                <button type="button" onClick={closeMain} aria-label={copy.closeClip}>
                  <Icon name="close" size={19} />
                  <span>{copy.closeClip}</span>
                </button>
              </div>
            )}
          </div>
          <div ref={stage} className={styles.video} data-started={playing && !floating}>
            <div className={styles.cover}>
              <picture className={styles.coverPhoto}>
                <source media="(max-width: 760px)" srcSet={main.mobileCoverUrl} />
                <Image
                  src={main.coverUrl}
                  alt=""
                  fill
                  loading="eager"
                  fetchPriority="high"
                  unoptimized
                  className={styles.coverImage}
                />
              </picture>
              <FilmPreview
                src={main.previewUrl}
                mobileSrc={main.mobilePreviewUrl}
                active={!playing && !loading && !clipOpen}
              />
            </div>
            <div className={styles.coverCopy}>
              <h1 id="about-title">{heading}</h1>
              <span className="sr-only" aria-live="polite">{loading ? copy.loadingFilm : ''}</span>
              {!playing && (
                <>
                  <button
                    ref={mainButton}
                    type="button"
                    className={styles.mainPlay}
                    aria-disabled={loading || undefined}
                    aria-busy={loading || undefined}
                    onClick={playMain}
                  >
                    <span className={styles.playGlyph}>
                      {loading ? <span className={styles.playSpinner} aria-hidden="true" /> : <Icon name="play" size={18} />}
                    </span>
                    <span className={styles.playLabels}>
                      <span data-inactive={loading}>{copy.playFilm}</span>
                      <span data-inactive={!loading}>{copy.loadingFilm}</span>
                    </span>
                    <time dateTime={`PT${main.durationSeconds}S`}>{formatFilmDuration(main.durationSeconds)}</time>
                  </button>
                  <noscript>
                    <a className={styles.mainPlay} href={main.videoUrl}>
                      <span className={styles.playGlyph}><Icon name="play" size={18} /></span>
                      <span>{copy.playFilm}</span>
                      <time dateTime={`PT${main.durationSeconds}S`}>{formatFilmDuration(main.durationSeconds)}</time>
                    </a>
                  </noscript>
                </>
              )}
            </div>
          </div>
          {playback === 'failed' && <p className={styles.videoError} role="status">{copy.videoUnavailable}</p>}
        </figure>
      </section>
      <FeaturedFilms films={shorts} copy={copy} onOpenChange={handleClipChange} />
    </>
  );
}
