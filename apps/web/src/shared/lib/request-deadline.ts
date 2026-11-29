/** Keep intentional cancellation separate from the deadline, including on older browsers. */
export function createRequestDeadline(parent: AbortSignal, milliseconds: number) {
  const controller = new AbortController();
  const cancel = () => controller.abort(parent.reason);
  if (parent.aborted) cancel();
  else parent.addEventListener('abort', cancel, { once: true });

  const timer = setTimeout(() => {
    controller.abort(new DOMException('Request timed out', 'TimeoutError'));
  }, milliseconds);

  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      parent.removeEventListener('abort', cancel);
    },
  };
}
