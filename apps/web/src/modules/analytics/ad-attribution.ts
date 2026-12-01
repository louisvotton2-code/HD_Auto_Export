import { normalizeAnalyticsAdCode } from '@hd/contracts/analytics';
import { explicitAdCode } from '@/shared/lib/ad-code';
import { getTrackingConsent } from '@/shared/lib/tracking-consent';

const key = 'hd-auto:ad-attribution:v1';
const idleLimit = 30 * 60 * 1000;

type Attribution = { code: string; lastActivity: number };
type Address = { path: string; code: ReturnType<typeof explicitAdCode> };
let memory: Attribution | null = null;
let observed: Address | undefined;

function read(now: number): Attribution | null {
  let value = memory;
  try {
    const current = sessionStorage.getItem(key);
    value = current ? JSON.parse(current) as Attribution : null;
  } catch { /* Keep state inside this document if storage is unavailable. */ }
  return value && typeof value.code === 'string' && normalizeAnalyticsAdCode(value.code) === value.code &&
    Number.isFinite(value.lastActivity) && now >= value.lastActivity && now - value.lastActivity < idleLimit
    ? value : null;
}

function write(value: Attribution | null) {
  memory = value;
  try {
    if (value) sessionStorage.setItem(key, JSON.stringify(value));
    else sessionStorage.removeItem(key);
  } catch { /* A blocked store cannot affect navigation or contact. */ }
}

function isContinuation() {
  // A new popup may inherit its opener's storage, but its later native page links are in-tab.
  if (window.opener && window.history.length === 1) return false;
  try {
    return new URL(document.referrer).origin === location.origin;
  } catch {
    return false;
  }
}

export function clearAdAttribution() {
  observed = undefined;
  write(null);
}

/** Capture an address once, without carrying its query through links or requests. */
export function observeAdAttribution(history = false, now = Date.now()) {
  if (getTrackingConsent() !== 'accepted' || ('prerendering' in document && document.prerendering)) return;
  const path = location.pathname;
  const code = explicitAdCode(new URLSearchParams(location.search));
  if (observed?.path === path && observed.code === code) return;

  const first = !observed;
  observed = { path, code };
  const navigation = first
    ? (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type
    : undefined;
  if (history || navigation === 'back_forward') return;
  if (code) {
    write({ code, lastActivity: now });
    return;
  }
  if (code === null || (first && navigation !== 'reload' && !isContinuation())) {
    write(null);
    return;
  }
  const prior = read(now);
  if (prior) write({ ...prior, lastActivity: now });
}

export function currentAdCode(now = Date.now()) {
  if (getTrackingConsent() !== 'accepted') return undefined;
  // A detail event can run while the query observer is being hydrated.
  observeAdAttribution(false, now);
  const prior = read(now);
  if (!prior) return undefined;
  write({ ...prior, lastActivity: now });
  return prior.code;
}
