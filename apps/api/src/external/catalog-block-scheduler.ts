// A queued request that cannot precompute may still require the worker after
// admission. Keep its FIFO position until admission or cancellation.
type WaitingRead = {
  state: 'waiting'|'dispatched'|'foreground-only';
  start: () => void;
};

export class CatalogBlockScheduler<T> {
  private foreground = 0;
  private waiting = new Set<WaitingRead>();
  private scheduled = false;

  constructor(private readonly idle: () => boolean) {}

  reserve(): () => void {
    this.foreground++;
    let reserved = true;
    return () => {
      if (!reserved) return;
      reserved = false;
      this.foreground--;
      this.wake();
    };
  }

  enqueue(start: () => T | undefined, signal: AbortSignal): () => T | undefined {
    let result: T | undefined;
    const entry: WaitingRead = {
      state:'waiting',
      start() {
        entry.state='foreground-only';
        if (signal.aborted) return;
        try { result=start(); }
        catch { return; }
        if (result!==undefined) entry.state='dispatched';
      },
    };
    const detach = () => {
      if (this.waiting.delete(entry)) this.wake();
      signal.removeEventListener('abort',detach);
    };
    if (!signal.aborted) {
      this.waiting.add(entry);
      signal.addEventListener('abort',detach,{once:true});
      this.wake();
    }
    return () => {
      detach();
      const claimed=result;
      result=undefined;
      return claimed;
    };
  }

  wake = (): void => {
    if (this.foreground || this.scheduled || this.waiting.size===0) return;
    this.scheduled=true;
    // Resolved source admissions reserve before this turn. Physical worker
    // completion (including detached calls) wakes the next candidate.
    setImmediate(()=>{
      this.scheduled=false;
      if (this.foreground || !this.idle()) return;
      for (const entry of this.waiting) {
        if (entry.state==='dispatched') continue;
        if (entry.state==='waiting') entry.start();
        return;
      }
    }).unref();
  };
}
