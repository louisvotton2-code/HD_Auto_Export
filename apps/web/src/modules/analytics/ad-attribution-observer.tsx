'use client';

import { useEffect } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { getTrackingConsent, subscribeTrackingConsent } from '@/shared/lib/tracking-consent';
import { clearAdAttribution, observeAdAttribution } from './ad-attribution';

export function AdAttributionObserver() {
  const pathname = usePathname();
  const search = useSearchParams()?.toString() ?? '';
  useEffect(() => {
    if (pathname === location.pathname && search === new URLSearchParams(location.search).toString()) {
      observeAdAttribution();
    }
  }, [pathname, search]);

  useEffect(() => {
    if (window.parent !== window) return;
    const update = () => {
      if (getTrackingConsent() === 'accepted') observeAdAttribution();
      else clearAdAttribution();
    };
    const history = () => observeAdAttribution(true);
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) history();
    };
    if (getTrackingConsent() !== 'accepted') clearAdAttribution();
    const unsubscribe = subscribeTrackingConsent(update);
    window.addEventListener('popstate', history);
    window.addEventListener('pageshow', restore);
    document.addEventListener('prerenderingchange', update);
    return () => {
      unsubscribe();
      window.removeEventListener('popstate', history);
      window.removeEventListener('pageshow', restore);
      document.removeEventListener('prerenderingchange', update);
    };
  }, []);
  return null;
}
