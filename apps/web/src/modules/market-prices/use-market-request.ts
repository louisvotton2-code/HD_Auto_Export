'use client';

import { useEffect, useMemo, useState } from 'react';

type RequestState<T> = { status: 'idle' | 'loading' }
  | { status: 'ready'; value: T }
  | { status: 'error'; code: number };

export function useMarketRequest<T>(url: string | null, parse: (data: unknown) => T, timeoutMs = 10_000) {
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(() => ({ url, parse, timeoutMs, attempt }), [url, parse, timeoutMs, attempt]);
  const [settled, setSettled] = useState<{ request: typeof request; state: RequestState<T> } | null>(null);
  useEffect(() => {
    const { url: requestUrl, parse, timeoutMs } = request;
    if (!requestUrl) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
    let current = true;
    async function load(requestUrl: string) {
      try {
        const response = await fetch(requestUrl, { signal: controller.signal, headers: { Accept: 'application/json' }, credentials: 'omit' });
        const state: RequestState<T> = response.ok
          ? { status: 'ready', value: parse(await response.json()) }
          : { status: 'error', code: response.status };
        if (current) setSettled({ request, state });
      } catch {
        if (current) setSettled({ request, state: { status: 'error', code: 503 } });
      } finally {
        window.clearTimeout(timeout);
      }
    }
    void load(requestUrl);
    return () => {
      current = false;
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [request]);
  const state: RequestState<T> = !url ? { status: 'idle' }
    : settled?.request === request ? settled.state : { status: 'loading' };
  return { state, retry: () => setAttempt(value => value + 1) };
}
