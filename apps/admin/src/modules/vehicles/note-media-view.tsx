import { Alert, Button, Empty, Image, Modal, Space, Spin, Typography } from 'antd';
import { useState } from 'react';
import { AdminVehicleResponseSchema, InternalNoteMediaListResponseSchema, type InternalNoteMediaAsset } from '@hd/contracts/admin';
import { usePrivateResource } from '../../shared/api/use-private-resource';
import styles from './note-media.module.css';

export function noteMediaListPath(vehicleId: string) {
  return `/api/v1/admin/vehicles/${encodeURIComponent(vehicleId)}/internal-note-media`;
}

export function NoteImages({ items, onRemove, disabled, names }: {
  items: readonly InternalNoteMediaAsset[];
  onRemove?: (id: string) => void;
  disabled?: boolean;
  names?: ReadonlyMap<string, string>;
}) {
  return <Image.PreviewGroup><ul className={styles.images}>{items.map((item, index) => <li key={item.id}>
    {item.previewPath && <Image src={item.previewPath} alt={names?.get(item.id) ?? `备注图片 ${index + 1}`} width={116} height={82}
      styles={{ image: { objectFit: 'cover' } }} />}
    {onRemove && <Button type="link" size="small" disabled={disabled} onClick={() => onRemove(item.id)}
      aria-label={`移除 ${names?.get(item.id) ?? `备注图片 ${index + 1}`}`}>移除</Button>}
  </li>)}</ul></Image.PreviewGroup>;
}

function NoteDetails({ vehicleId }: { vehicleId: string }) {
  const [revision, setRevision] = useState(0);
  const vehicle = usePrivateResource(`/api/v1/admin/vehicles/${encodeURIComponent(vehicleId)}`, AdminVehicleResponseSchema, revision, 12_000);
  const media = usePrivateResource(noteMediaListPath(vehicleId), InternalNoteMediaListResponseSchema, revision, 12_000);
  if (vehicle.loading || media.loading) return <Spin description="正在读取备注…" />;
  const record = vehicle.data?.data;
  const images = media.data?.data.items;
  if (vehicle.error || media.error || record?.id !== vehicleId || !images || images.some(item => item.vehicleId !== vehicleId)) {
    return <Alert type="error" showIcon title="备注读取失败" description={vehicle.error ?? media.error ?? '返回的备注资料与当前车辆不一致。'}
      action={<Button size="small" onClick={() => { vehicle.resume(); media.resume(); setRevision(value => value + 1); }}>重试</Button>} />;
  }
  const notes = record.draft.internal.notes?.trim();
  return <Space orientation="vertical" size="middle" className={styles.details}>
    {notes ? <Typography.Paragraph className={styles.fullText}>{notes}</Typography.Paragraph>
      : images.length > 0 && <Typography.Text type="secondary">无文字备注</Typography.Text>}
    {images.length > 0 ? <NoteImages items={images} /> : !notes && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无备注" />}
  </Space>;
}

export function VehicleNoteDetails({ target, onClose }: { target: { id: string; stockCode: string } | null; onClose: () => void }) {
  return <Modal open={target !== null} title={target ? `备注详情 · ${target.stockCode}` : '备注详情'} destroyOnHidden
    footer={<Button onClick={onClose}>关闭</Button>} onCancel={onClose}>
    {target && <NoteDetails key={target.id} vehicleId={target.id} />}
  </Modal>;
}
