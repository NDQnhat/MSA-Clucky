import React, { useCallback, useEffect, useState } from 'react';
import { Button, Card, Col, Input, InputNumber, Modal, Row, Select, Space, Statistic, Table, Tag, Typography } from 'antd';
import { CheckCircleOutlined, ReloadOutlined } from '@ant-design/icons';
import { useTranslation } from 'react-i18next';
import { message } from '../../components/feedback';
import { useAuth } from '../../context/AuthContext';
import { formatMoney, normalizeLocale } from '../../i18n/core';
import { getErrorMessage, liveShippingApi, storesApi, type CodSettlementItem, type CodSettlementSummary, type Store } from '../../lib/api';

function vnd(v: number | null | undefined, locale: string) {
  return formatMoney(Math.round(Number(v ?? 0)), normalizeLocale(locale));
}

export const CodSettlementsPage: React.FC = () => {
  const { t, i18n } = useTranslation('shipping');
  const formatVnd = (v?: number | null) => vnd(v, i18n.language);
  const { user, isAdmin } = useAuth();
  const [summary, setSummary] = useState<CodSettlementSummary | null>(null);
  const [stores, setStores] = useState<Store[]>([]);
  const [selectedStoreId, setSelectedStoreId] = useState<number | undefined>();
  const [statusFilter, setStatusFilter] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const [target, setTarget] = useState<CodSettlementItem | null>(null);
  const [remittedAmount, setRemittedAmount] = useState<number>(0);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!isAdmin) return;
    storesApi.list(false).then(setStores).catch(() => setStores([]));
  }, [isAdmin]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const storeId = isAdmin ? selectedStoreId : (user.storeId ? Number(user.storeId) : undefined);
      setSummary(await liveShippingApi.codSettlements({ storeId, status: statusFilter }));
    } catch (e) {
      message.error(getErrorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [isAdmin, selectedStoreId, user.storeId, statusFilter]);

  useEffect(() => { void load(); }, [load]);

  const openRemit = (item: CodSettlementItem) => {
    setTarget(item);
    setRemittedAmount(Number(item.expectedAmount));
    setNote('');
  };

  const confirmRemit = async () => {
    if (!target) return;
    setBusy(true);
    try {
      await liveShippingApi.remitCod(target.orderId, { remittedAmount, note: note.trim() || undefined });
      message.success(t('cod.remitted'));
      setTarget(null);
      await load();
    } catch (e) {
      message.error(getErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ padding: 24 }}>
      <Row gutter={16} style={{ marginBottom: 16 }}>
        <Col xs={24} sm={8}>
          <Card><Statistic title={t('cod.pendingCount')} value={summary?.pendingCount ?? 0} /></Card>
        </Col>
        <Col xs={24} sm={8}>
          <Card><Statistic title={t('cod.pendingAmount')} value={summary?.totalPendingAmount ?? 0} suffix={t('cod.currencySuffix')} /></Card>
        </Col>
        <Col xs={24} sm={8}>
          <Card><Statistic title={t('cod.remittedAmount')} value={summary?.totalRemittedAmount ?? 0} suffix={t('cod.currencySuffix')} /></Card>
        </Col>
      </Row>

      <Card
        title={<Typography.Title level={4} style={{ margin: 0 }}>{t('cod.title')}</Typography.Title>}
        extra={
          <Space>
            {isAdmin && (
              <Select
                allowClear
                showSearch
                optionFilterProp="label"
                placeholder={t('cod.allBranches')}
                value={selectedStoreId}
                onChange={setSelectedStoreId}
                style={{ width: 220 }}
                options={stores.map((s) => ({ value: s.id, label: `${s.name} (#${s.id})` }))}
              />
            )}
            <Select
              allowClear
              placeholder={t('cod.filterStatus')}
              value={statusFilter}
              onChange={setStatusFilter}
              style={{ width: 200 }}
              options={[
                { value: 'COLLECTED_BY_RIDER', label: 'COLLECTED_BY_RIDER' },
                { value: 'REMITTED_TO_STORE', label: 'REMITTED_TO_STORE' },
                { value: 'DISCREPANCY', label: 'DISCREPANCY' },
              ]}
            />
            <Button icon={<ReloadOutlined />} onClick={() => void load()}>{t('reload')}</Button>
          </Space>
        }
      >
        <Table
          rowKey="id"
          loading={loading}
          dataSource={summary?.items ?? []}
          pagination={{ pageSize: 15 }}
          columns={[
            { title: t('cod.orderId'), dataIndex: 'orderId', render: (v: number) => `#${v}` },
            { title: t('cod.driver'), dataIndex: 'shipperName' },
            { title: t('cod.expected'), dataIndex: 'expectedAmount', render: (v: number) => formatVnd(v) },
            { title: t('cod.collected'), dataIndex: 'collectedAmount', render: (v: number) => formatVnd(v) },
            { title: t('cod.remittedCol'), dataIndex: 'remittedAmount', render: (v?: number) => v != null ? formatVnd(v) : '—' },
            { title: t('cod.variance'), dataIndex: 'varianceAmount', render: (v?: number) => v != null ? formatVnd(v) : '—' },
            {
              title: t('cod.status'),
              dataIndex: 'status',
              render: (v: string) => (
                <Tag color={v === 'REMITTED_TO_STORE' ? 'success' : v === 'DISCREPANCY' ? 'error' : 'warning'}>{v}</Tag>
              ),
            },
            {
              title: t('cod.actions'),
              render: (_: unknown, r: CodSettlementItem) =>
                r.status === 'COLLECTED_BY_RIDER' ? (
                  <Button type="primary" size="small" icon={<CheckCircleOutlined />} onClick={() => openRemit(r)}>
                    {t('cod.confirmRemit')}
                  </Button>
                ) : (
                  <Tag>{r.remittedAt ? new Date(r.remittedAt).toLocaleString('vi-VN') : '—'}</Tag>
                ),
            },
          ]}
        />
      </Card>

      <Modal
        title={`${t('cod.confirmRemit')} — #${target?.orderId ?? ''}`}
        open={Boolean(target)}
        onCancel={() => setTarget(null)}
        onOk={() => void confirmRemit()}
        confirmLoading={busy}
        destroyOnHidden
      >
        <p>{t('cod.expected')}: <strong>{formatVnd(target?.expectedAmount)}</strong></p>
        <div style={{ marginBottom: 12 }}>
          <label style={{ display: 'block', marginBottom: 4 }}>{t('cod.actualRemitted')}</label>
          <InputNumber
            min={0}
            value={remittedAmount}
            onChange={(v) => setRemittedAmount(Number(v ?? 0))}
            style={{ width: '100%' }}
          />
          {target && remittedAmount !== target.expectedAmount && (
            <Tag color="warning" style={{ marginTop: 8 }}>
              {t('cod.variance')}: {formatVnd(remittedAmount - target.expectedAmount)}
            </Tag>
          )}
        </div>
        <Input.TextArea rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder={t('cod.notePlaceholder')} />
      </Modal>
    </div>
  );
};
