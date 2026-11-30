import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Form, Space, Spin, Typography, Upload } from 'antd';
import { CloudUploadOutlined } from '@ant-design/icons';
import {
  InternalNoteMediaAssetResponseSchema, InternalNoteMediaListResponseSchema, InternalNoteMediaUploadResponseSchema,
  MAX_INTERNAL_NOTE_MEDIA, type InternalNoteMediaAsset,
} from '@hd/contracts/admin';
import { ApiClientError, emptyApiResponse, requestWithTimeout } from '../../shared/api/client';
import { usePrivateResource } from '../../shared/api/use-private-resource';
import { finishMediaUpload, validateMediaFile, type MediaTransport } from './media-upload';
import { NoteImages, noteMediaListPath } from './note-media-view';
import styles from './note-media.module.css';

const apiPath = '/api/v1/admin/internal-note-media';
const assetPath = (id: string) => `${apiPath}/${encodeURIComponent(id)}`;
type FailedFile = { key: string; file: File; asset?: InternalNoteMediaAsset; error: string; uncertainPermit?: boolean };

export function NoteMediaEditor({ vehicleId, draftVersion, ids, onChange, onBusyChange, disabled, canWrite, active }: {
  vehicleId: string;
  draftVersion: number;
  ids: readonly string[] | null;
  onChange: (ids: string[] | null) => void;
  onBusyChange: (busy: boolean) => void;
  disabled: boolean;
  canWrite: boolean;
  active: boolean;
}) {
  const [opened, setOpened] = useState(active);
  const [revision, setRevision] = useState(0);
  const resource = usePrivateResource(active || opened ? noteMediaListPath(vehicleId) : null,
    InternalNoteMediaListResponseSchema, `${draftVersion}:${revision}`, 12_000);
  const [busy, setBusy] = useState(false);
  const [failures, setFailures] = useState<FailedFile[]>([]);
  const [names, setNames] = useState(new Map<string, string>());
  const [feedback, setFeedback] = useState<{ error: boolean; message: string } | null>(null);
  const operation = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const data = resource.data?.data;
  const savedIds = data?.items.map(item => item.id) ?? [];
  const selected = ids ?? savedIds;
  const assets = new Map([...data?.items ?? [], ...data?.uploads ?? []].map(item => [item.id, item]));
  const attached = selected.flatMap(id => assets.get(id) ?? []);
  const locked = disabled || busy || !canWrite;

  useEffect(() => { if (active) setOpened(true); }, [active]);
  useEffect(() => { setFeedback(null); }, [draftVersion]);
  useEffect(() => {
    mounted.current = true;
    const expire = () => operation.current?.abort();
    window.addEventListener('admin:unauthorized', expire);
    return () => { mounted.current = false; window.removeEventListener('admin:unauthorized', expire); expire(); };
  }, []);

  function updateSelection(next: string[]) {
    onChange(next.length === savedIds.length && next.every((id, index) => id === savedIds[index]) ? null : next);
  }

  async function run(action: (signal: AbortSignal, transport: MediaTransport<InternalNoteMediaAsset>) => Promise<void>) {
    if (locked || operation.current || !data) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true); onBusyChange(true); setFeedback(null);
    const send = async (path: string, options?: RequestInit) => (await requestWithTimeout(path, InternalNoteMediaAssetResponseSchema, 30_000,
      { ...options, signal: controller.signal })).data;
    const transport: MediaTransport<InternalNoteMediaAsset> = {
      get: id => send(assetPath(id)),
      upload: (asset, file, type) => send(`${assetPath(asset.id)}/content`, {
        method: 'PUT', body: file, headers: { 'Content-Type': type, 'If-Match': String(asset.version) },
      }),
      complete: asset => send(`${assetPath(asset.id)}/complete`, { method: 'POST', body: JSON.stringify({ version: asset.version }) }),
    };
    try {
      await action(controller.signal, transport);
    } catch (failure) {
      if (!controller.signal.aborted) setFeedback({ error: true, message: failure instanceof Error ? failure.message : '备注图片操作失败，请重试。' });
    } finally {
      operation.current = null;
      if (mounted.current) { setBusy(false); onBusyChange(false); }
      if (!controller.signal.aborted) setRevision(value => value + 1);
    }
  }

  function upload(tasks: Pick<FailedFile, 'key' | 'file' | 'asset'>[]) {
    void run(async (signal, transport) => {
      const next = [...selected];
      let completed = 0;
      for (const task of tasks) {
        if (signal.aborted) break;
        let asset = task.asset;
        let claiming = false;
        try {
          const invalid = validateMediaFile(task.file);
          if (invalid) throw new Error(invalid);
          if (next.length >= MAX_INTERNAL_NOTE_MEDIA) throw new Error(`备注最多保存 ${MAX_INTERNAL_NOTE_MEDIA} 张图片，请先移除一张。`);
          if (!asset) {
            claiming = true;
            const { data: permit } = await requestWithTimeout(`${apiPath}/uploads`, InternalNoteMediaUploadResponseSchema, 15_000, {
              method: 'POST', signal, body: JSON.stringify({ vehicleId, filename: task.file.name, contentType: task.file.type, sizeBytes: task.file.size }),
            });
            if (permit.media.vehicleId !== vehicleId) throw new Error('上传许可与当前车辆不一致。');
            asset = permit.media;
          }
          const ready = await finishMediaUpload(asset, task.file, Boolean(task.asset), transport, value => { asset = value; });
          if (signal.aborted) return;
          if (!next.includes(ready.id)) next.push(ready.id);
          setNames(current => new Map(current).set(ready.id, task.file.name));
          setFailures(current => current.filter(item => item.key !== task.key));
          completed++;
        } catch (failure) {
          if (signal.aborted) return;
          const rejected = failure instanceof ApiClientError && failure.status >= 400 && failure.status < 500;
          const uncertainPermit = claiming && !asset && !rejected;
          const error = failure instanceof Error ? failure.message : '上传失败。';
          setFailures(current => [...current.filter(item => item.key !== task.key), { ...task, asset, error, uncertainPermit }]);
        }
      }
      if (signal.aborted) return;
      updateSelection(next);
      setFeedback(completed ? { error: false, message: `${completed} 张图片已上传，请保存草稿以保存备注图片。` } : null);
    });
  }

  if (!active) return null;
  if (resource.loading) return <Spin description="正在读取备注图片…" />;
  if (resource.error || !data || [...assets.values()].some(item => item.vehicleId !== vehicleId)) {
    return <Alert type="error" showIcon title="备注图片读取失败" description={resource.error ?? '返回的图片与当前车辆不一致。'}
      action={<Button size="small" disabled={busy} onClick={() => { resource.resume(); setRevision(value => value + 1); }}>重试</Button>} />;
  }
  const pending = data.uploads.filter(item => !selected.includes(item.id) && !failures.some(failure => failure.asset?.id === item.id));
  const missing = selected.filter(id => !assets.has(id));
  const pickerDisabled = locked || attached.length >= MAX_INTERNAL_NOTE_MEDIA || data.used >= data.limit;

  return <Space orientation="vertical" size="middle" className={styles.details}>
    {canWrite && <Form.Item label="上传备注图片" htmlFor="note-image-upload"
      help={`仅员工可见。JPEG、PNG 或 WebP，单张最大 10 MiB，备注最多保存 ${MAX_INTERNAL_NOTE_MEDIA} 张。`}>
      <Upload.Dragger id="note-image-upload" aria-label="上传备注图片" multiple accept="image/jpeg,image/png,image/webp"
        showUploadList={false} disabled={pickerDisabled} beforeUpload={(file, files) => {
          if (file === files[0]) upload(files.map((item, index) => ({ file: item, key: `${file.uid}:${index}` })));
          return Upload.LIST_IGNORE;
        }}>
        <p className="ant-upload-drag-icon"><CloudUploadOutlined /></p>
        <p className="ant-upload-text">点击选择图片，或将文件拖到这里</p>
      </Upload.Dragger>
    </Form.Item>}
    {busy && <Alert type="info" showIcon title="正在处理备注图片" />}
    {feedback && <Alert role={feedback.error ? 'alert' : 'status'} type={feedback.error ? 'error' : 'success'} showIcon title={feedback.message} />}
    {!busy && data.used >= data.limit && <Alert type="warning" showIcon title="备注图片上传名额已满" description="请先回收不需要的上传，再继续。" />}
    {ids !== null && <Typography.Text type="secondary">备注图片有未保存的更改，请保存草稿。</Typography.Text>}
    {missing.length > 0 && <Alert type="warning" showIcon title={`${missing.length} 张未保存的图片已不可用`}
      action={<Button size="small" disabled={locked} onClick={() => updateSelection(selected.filter(id => assets.has(id)))}>从当前备注移除</Button>} />}
    {attached.length > 0 && <NoteImages items={attached} names={names} disabled={locked}
      onRemove={canWrite ? id => { setFeedback(null); updateSelection(selected.filter(value => value !== id)); } : undefined} />}
    {failures.length > 0 && <div aria-label="备注图片上传失败">
      <Typography.Text strong>以下图片尚未保存</Typography.Text>
      <ul className={styles.tasks}>{failures.map(task => <li key={task.key}>
        <Typography.Text>{task.file.name} · {task.error}</Typography.Text>
        {task.uncertainPermit ? <><Typography.Text type="secondary">请先核对待处理上传，再重新选择此图。</Typography.Text>
          <Button type="link" size="small" disabled={locked} onClick={() => setRevision(value => value + 1)}>重新读取上传记录</Button></>
          : <Button type="link" size="small" disabled={locked} onClick={() => upload([task])}>重试 {task.file.name}</Button>}
        <Button type="link" size="small" disabled={locked} onClick={() => setFailures(current => current.filter(item => item.key !== task.key))}>清除提示</Button>
      </li>)}</ul>
    </div>}
    {canWrite && pending.length > 0 && <div>
      <Typography.Text strong>待处理的备注上传</Typography.Text>
      <ul className={styles.tasks}>{pending.map((asset, index) => <li key={asset.id}>
        <Typography.Text>{names.get(asset.id) ?? `上传 ${index + 1}`} · {asset.status === 'ready' ? '已处理，待加入草稿' : '尚未完成'}</Typography.Text>
        {(asset.status === 'ready' || asset.status === 'uploaded') && <Button type="link" size="small" disabled={locked || selected.length >= MAX_INTERNAL_NOTE_MEDIA}
          onClick={() => void run(async (signal, transport) => {
            await finishMediaUpload(asset, null, true, transport);
            if (!signal.aborted) updateSelection([...selected, asset.id]);
          })}>加入当前备注</Button>}
        <Button type="link" size="small" disabled={locked} onClick={() => void run(async signal => {
          await requestWithTimeout(assetPath(asset.id), emptyApiResponse, 15_000, {
            method: 'DELETE', signal, body: JSON.stringify({ version: asset.version }),
          });
          if (!signal.aborted) setFeedback({ error: false, message: '未保存的图片已回收。' });
        })}>回收上传</Button>
      </li>)}</ul>
    </div>}
  </Space>;
}
