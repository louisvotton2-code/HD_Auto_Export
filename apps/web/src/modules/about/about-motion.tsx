'use client';

import { useEffect, useRef, type ReactNode } from 'react';

export function AboutMotion({ className, children }: { className: string; children: ReactNode }) {
  const page = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!page.current || !('IntersectionObserver' in window) ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        (entry.target as HTMLElement).dataset.aboutMotion = '';
        observer.unobserve(entry.target);
      }
    }, { threshold: .14 });

    for (const section of page.current.querySelectorAll('[data-about-reveal]')) observer.observe(section);
    return () => observer.disconnect();
  }, []);

  return <main id="main" ref={page} className={className}>{children}</main>;
}
