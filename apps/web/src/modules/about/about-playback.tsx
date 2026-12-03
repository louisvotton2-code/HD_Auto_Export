'use client';

import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';

const PlaybackContext = createContext<{
  filmActive: boolean;
  setFilmActive: (active: boolean) => void;
} | null>(null);

export function AboutPlaybackProvider({ children }: { children: ReactNode }) {
  const [filmActive, setFilmActive] = useState(false);
  const value = useMemo(() => ({ filmActive, setFilmActive }), [filmActive]);
  return <PlaybackContext.Provider value={value}>{children}</PlaybackContext.Provider>;
}

export function useAboutPlayback() {
  const context = useContext(PlaybackContext);
  if (!context) throw new Error('About film players require AboutPlaybackProvider.');
  return context;
}
