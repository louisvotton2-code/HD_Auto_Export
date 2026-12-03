import { useEffect, useRef, useState } from 'react';
import { CarOutlined } from '@ant-design/icons';
import { Button, Image } from 'antd';
import styles from './vehicles-page.module.css';

const pendingCovers = new Map<Element, () => void>();
let coverObserver: IntersectionObserver | undefined;

function observeCover(element: Element, show: () => void) {
  if (typeof IntersectionObserver === 'undefined') {
    show();
    return;
  }
  const observer = coverObserver ??= new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const start = pendingCovers.get(entry.target);
      observer.unobserve(entry.target);
      pendingCovers.delete(entry.target);
      start?.();
    }
  }, { rootMargin: '240px 0px' });

  pendingCovers.set(element, show);
  observer.observe(element);
  return () => {
    observer.unobserve(element);
    pendingCovers.delete(element);
  };
}

export function VehicleListCover({ mediaId, alt, stockCode }: { mediaId: string; alt: string; stockCode: string }) {
  const container = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [nearViewport, setNearViewport] = useState(false);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [preview, setPreview] = useState<'open' | 'closing' | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const src = `/api/v1/admin/media/${encodeURIComponent(mediaId)}/preview`;

  useEffect(() => {
    if (container.current) return observeCover(container.current, () => setNearViewport(true));
  }, []);

  const failed = status === 'error';
  const ready = status === 'ready';
  return <span ref={container} className={`vehicle-thumb-placeholder ${styles.cover}`}>
    {!nearViewport ? <CarOutlined aria-hidden /> : <button ref={trigger} type="button" className={styles.coverButton}
      aria-label={`${failed ? '重试加载' : '查看'} ${stockCode} 封面`} aria-disabled={!failed && !ready}
      aria-haspopup={ready ? 'dialog' : undefined} tabIndex={ready || failed ? 0 : -1}
      onClick={() => {
        if (failed) setStatus('loading');
        if (ready) {
          trigger.current?.focus();
          setPreviewFailed(false);
          setPreview('open');
        }
      }}>
      {!ready && (failed ? <span className={styles.coverRetry}>重试</span> : <CarOutlined aria-hidden />)}
      {!failed && <img src={src} alt="" width={84} height={60} decoding="async" hidden={!ready}
        onLoad={() => setStatus('ready')} onError={() => setStatus('error')} />}
    </button>}
    {preview && <Image.PreviewGroup items={[src]} preview={{
      open: preview === 'open',
      alt,
      onOpenChange: open => { if (!open) setPreview('closing'); },
      afterOpenChange: open => { if (!open) setPreview(null); },
      countRender: () => null,
      actionsRender: actions => previewFailed ? null : actions,
      imageRender: node => previewFailed
        ? <Button onClick={event => {
          event.currentTarget.closest<HTMLElement>('[role="dialog"]')?.focus();
          setPreviewFailed(false);
        }}>重试加载封面</Button>
        : <span onErrorCapture={() => setPreviewFailed(true)}>{node}</span>,
    }} />}
  </span>;
}
