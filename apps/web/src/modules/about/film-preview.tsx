'use client';

import { useEffect, useRef, useState } from 'react';
import styles from './about.module.css';

type Connection = EventTarget & { saveData?: boolean; effectiveType?: string };

export function FilmPreview({ src, mobileSrc, active }: {
  src: string;
  mobileSrc: string;
  active: boolean;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const [ready, setReady] = useState(false);
  const [restricted, setRestricted] = useState(false);

  useEffect(() => {
    const player = video.current;
    if (!player || !active || !('IntersectionObserver' in window)) return;

    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const connection = (navigator as Navigator & { connection?: Connection }).connection;
    let visible = false;
    let requested = false;

    function update() {
      if (!player) return;
      const blocksPreview = motion.matches || connection?.saveData === true ||
        ['slow-2g', '2g'].includes(connection?.effectiveType ?? '');
      setRestricted(blocksPreview);
      if (blocksPreview || !visible || document.hidden) {
        requested = false;
        player.pause();
        return;
      }
      const attached = player.getAttribute('src');
      if (attached !== src && attached !== mobileSrc) {
        player.muted = true;
        player.src = window.matchMedia('(max-width: 760px)').matches ? mobileSrc : src;
      }
      if (requested) return;
      requested = true;
      void player.play().catch(() => {
        // Keep the still cover on browsers that restrict muted autoplay.
      });
    }

    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting && entry.intersectionRatio >= .1;
      update();
    }, { threshold: .1 });

    observer.observe(player);
    motion.addEventListener('change', update);
    connection?.addEventListener('change', update);
    document.addEventListener('visibilitychange', update);
    update();
    return () => {
      observer.disconnect();
      motion.removeEventListener('change', update);
      connection?.removeEventListener('change', update);
      document.removeEventListener('visibilitychange', update);
      player.pause();
    };
  }, [active, src, mobileSrc]);

  return (
    <video
      ref={video}
      className={styles.previewVideo}
      data-ready={ready && !restricted}
      aria-hidden="true"
      preload="none"
      muted
      playsInline
      loop
      tabIndex={-1}
      onPlaying={() => setReady(true)}
      onError={() => setReady(false)}
    />
  );
}
