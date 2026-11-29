import { afterEach, expect, test, vi } from 'vitest';
import { createRequestDeadline } from './request-deadline';

afterEach(() => vi.useRealTimers());

test('the deadline fails the request without marking its owner as cancelled', () => {
  vi.useFakeTimers();
  const owner = new AbortController();
  const deadline = createRequestDeadline(owner.signal, 8000);
  vi.advanceTimersByTime(7999);
  expect(deadline.signal.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  expect(deadline.signal.reason).toHaveProperty('name', 'TimeoutError');
  expect(owner.signal.aborted).toBe(false);
  deadline.dispose();
});

test('owner cancellation propagates and disposal cleans up the timer and listener', () => {
  vi.useFakeTimers();
  const owner = new AbortController();
  const running = createRequestDeadline(owner.signal, 8000);
  const finished = createRequestDeadline(owner.signal, 8000);
  finished.dispose();
  owner.abort();
  const cancelled = createRequestDeadline(owner.signal, 8000);
  expect(running.signal.reason).toBe(owner.signal.reason);
  expect(cancelled.signal.reason).toBe(owner.signal.reason);
  running.dispose();
  cancelled.dispose();
  vi.advanceTimersByTime(8000);
  expect(finished.signal.aborted).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});
