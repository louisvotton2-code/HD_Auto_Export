import { useEffect, useState } from 'react';
import { Alert, Button, Card, Empty, Space, Spin, Table, Typography, type TableColumnsType } from 'antd';
import { AnalyticsAdSourcesCreativeResponseSchema, AnalyticsAdSourcesResponseSchema, type AnalyticsAdSources } from '@hd/contracts/analytics';
import { usePrivateResource } from '../../shared/api/use-private-resource';
import type { DateRange } from './analytics-range';
import { reportTime } from './v2-report-model';
import styles from './site-analytics.module.css';

type AdSource = AnalyticsAdSources['items'][number];
const numberFormat = new Intl.NumberFormat('zh-CN');
const renderCount = (value: number | null) => value === null
  ? <Typography.Text type="secondary">未采集</Typography.Text> : numberFormat.format(value);
const columns: TableColumnsType<AdSource> = [
  { title: '广告编号', dataIndex: 'adCode', width: 110, render: (code: string) => <Typography.Text strong>{code}</Typography.Text> },
  { title: '到站访问数', dataIndex: 'landingVisits', width: 115, align: 'right', render: renderCount },
  { title: '车辆详情浏览', dataIndex: 'detailViews', width: 135, align: 'right', render: renderCount },
  { title: 'WhatsApp 点击', dataIndex: 'whatsappClicks', width: 130, align: 'right', render: renderCount },
  { title: 'Telegram 点击', dataIndex: 'telegramClicks', width: 130, align: 'right', render: renderCount },
];

export function AdSourcesRanking({ days, refresh }: { days: DateRange; refresh: number }) {
  const [retry, setRetry] = useState(0);
  const [legacyRefresh, setLegacyRefresh] = useState<number | null>(null);
  const creative = legacyRefresh !== refresh;
  const query = new URLSearchParams({ startDate: days.from, endDate: days.to });
  if (creative) query.set('view', 'creative');
  const path = `/api/v1/admin/analytics/ad-sources?${query}`;
  const [requested, setRequested] = useState({ path, refresh, retry, creative });
  const { data, loading: reading, error: readError, errorStatus, failure, resume } = usePrivateResource(
    requested.path, requested.creative ? AnalyticsAdSourcesCreativeResponseSchema : AnalyticsAdSourcesResponseSchema,
    `${requested.refresh}:${requested.retry}`, 12_000);
  const waiting = requested.path !== path || requested.refresh !== refresh || requested.retry !== retry;
  const unauthorized = errorStatus === 401 || errorStatus === 403;
  // v2.1.7 rejects the additional query key as a single root-level validation error.
  const unsupportedView = creative && requested.creative && requested.refresh === refresh
    && failure?.status === 400 && failure.code === 'INVALID_REQUEST' && failure.fields.length === 1
    && failure.fields[0]?.path === 'request' && failure.fields[0].code === 'INVALID_FIELD';
  const loading = !unauthorized && (waiting || reading || unsupportedView);

  useEffect(() => {
    if (unsupportedView) { setLegacyRefresh(refresh); return; }
    if (!waiting || reading || (unauthorized && requested.refresh === refresh)) return;
    // The API accepts one active ad report read. Apply only the latest selection once it settles.
    if (errorStatus === 401) resume();
    setRequested({ path, refresh, retry, creative });
  }, [path, refresh, retry, creative, waiting, reading, unauthorized, errorStatus, requested.refresh, resume, unsupportedView]);

  const report = loading ? undefined : data?.data;
  const mismatched = report && (report.startDate !== days.from || report.endDate !== days.to);
  const error = mismatched ? '服务返回的广告统计日期与当前选择不一致。'
    : errorStatus === 404 ? '当前后台接口尚未提供广告来源统计。' : readError;

  return <section id="ad-sources" aria-labelledby="ad-sources-heading" className={styles.section}>
    <Card title={<h2 id="ad-sources-heading" className={styles.panelHeading}>广告来源排行</h2>}>
      <Space orientation="vertical" size="middle" className={styles.reportBody}>
        <Typography.Text type="secondary">到站访问按同一 IP、同一广告去重，自上次计入满 60 分钟后可再计一次。</Typography.Text>
        {loading ? <Spin description="正在读取广告来源排行…" />
          : error ? <Alert showIcon type={errorStatus === 404 ? 'info' : 'error'}
            title={errorStatus === 404 ? '广告来源排行暂不可用' : '广告来源排行读取失败'} description={error}
            action={!unauthorized
              ? <Button size="small" aria-label="重试广告来源排行" onClick={() => setRetry(value => value + 1)}>重试</Button> : undefined} />
          : report && <>
            <Typography.Text type="secondary">采集开始时间　{report.collectionStartedAt ? `${reportTime(report.collectionStartedAt)}（北京时间）` : '暂无记录'}</Typography.Text>
            {!requested.creative && <Typography.Text type="secondary">当前接口仅提供原广告编号，视频素材暂不可用。</Typography.Text>}
            {report.coverage === 'partial' && <Alert showIcon type="warning" title="所选期间采集不完整，显示已记录的数据。" />}
            {report.coverage === 'not_collected' || report.items.length === 0
              ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={report.coverage === 'not_collected' ? '所选期间未采集广告来源数据' : '所选期间暂无广告来源记录'} />
              : <Table<AdSource> rowKey="adCode" columns={columns} dataSource={report.items} size="small"
                scroll={{ x: 620 }} pagination={{ pageSize: 12, hideOnSinglePage: true, showSizeChanger: false }} />}
          </>}
      </Space>
    </Card>
  </section>;
}
