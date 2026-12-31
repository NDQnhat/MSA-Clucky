import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Button, Card, Form, Input, Modal, Select, Space, Table, Tag, Typography } from 'antd';
import { KeyOutlined, LockOutlined, PlusOutlined, ReloadOutlined, UnlockOutlined } from '@ant-design/icons';
import { useTranslation } from 'react-i18next';
import { message } from '../../components/feedback';
import { useAuth } from '../../context/AuthContext';
import { getErrorMessage, liveShippingApi, shipperAdminApi, storesApi, type DriverProfileItem, type Store } from '../../lib/api';

const PRESENCE_META: Record<string, { color: string; labelKey: string }> = {
  AVAILABLE: { color: 'green', labelKey: 'drivers.presenceAvailable' },
  BUSY: { color: 'gold', labelKey: 'drivers.presenceBusy' },
  OFFLINE: { color: 'default', labelKey: 'drivers.presenceOffline' },
};

interface ShipperAccount {
  id: number;
  fullName: string;
  email: string;
  phone?: string | null;
  storeId: number;
  status: string;
}

export const ShippersPage: React.FC = () => {
  const { t } = useTranslation('shipping');
  const { user, isAdmin } = useAuth();
  const [accounts, setAccounts] = useState<ShipperAccount[]>([]);
  const [profiles, setProfiles] = useState<Record<number, DriverProfileItem>>({});
  const [stores, setStores] = useState<Store[]>([]);
  const [loading, setLoading] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [resetTarget, setResetTarget] = useState<ShipperAccount | null>(null);
  const [busy, setBusy] = useState(false);
  const [createForm] = Form.useForm();
  const [resetForm] = Form.useForm();

  const storeMap = useMemo(() => {
    const m: Record<number, string> = {};
    stores.forEach((s) => { m[s.id] = s.name; });
    return m;
  }, [stores]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const storeId = isAdmin ? undefined : (user.storeId ? Number(user.storeId) : undefined);
      const [list, storeList] = await Promise.all([
        shipperAdminApi.list({ storeId }),
        storesApi.list(false).catch(() => [] as Store[]),
      ]);
      setAccounts(list);
      setStores(storeList);
      const profileMap: Record<number, DriverProfileItem> = {};
      const branch = await liveShippingApi.branchDrivers(storeId).catch(() => null);
      branch?.drivers.forEach((d) => { profileMap[d.userId] = d; });
      setProfiles(profileMap);
    } catch (e) {
      message.error(getErrorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [isAdmin, user.storeId]);

  useEffect(() => { void load(); }, [load]);

  const handleCreate = async (values: { fullName: string; email: string; phone: string; password: string; storeId?: number }) => {
    setBusy(true);
    try {
      await shipperAdminApi.create({
        ...values,
        storeId: isAdmin ? values.storeId : (user.storeId ? Number(user.storeId) : undefined),
      });
      message.success(t('drivers.created'));
      setCreateOpen(false);
      createForm.resetFields();
      await load();
    } catch (e) {
      message.error(getErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const toggleLock = async (record: ShipperAccount) => {
    const locked = record.status === 'ACTIVE';
    try {
      await shipperAdminApi.setStatus(record.id, { locked });
      message.success(locked ? t('drivers.locked') : t('drivers.unlocked'));
      await load();
    } catch (e) {
      message.error(getErrorMessage(e));
    }
  };

  const handleReset = async (values: { newPassword: string }) => {
    if (!resetTarget) return;
    setBusy(true);
    try {
      await shipperAdminApi.resetPassword(resetTarget.id, values.newPassword);
      message.success(t('drivers.passwordReset'));
      setResetTarget(null);
      resetForm.resetFields();
    } catch (e) {
      message.error(getErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ padding: 24 }}>
      <Card
        title={<Typography.Title level={4} style={{ margin: 0 }}>{t('drivers.title')}</Typography.Title>}
        extra={
          <Space>
            <Button icon={<ReloadOutlined />} onClick={() => void load()}>{t('reload')}</Button>
            <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreateOpen(true)}>{t('drivers.create')}</Button>
          </Space>
        }
      >
        <Table
          rowKey="id"
          loading={loading}
          dataSource={accounts}
          pagination={{ pageSize: 15 }}
          columns={[
            { title: 'ID', dataIndex: 'id', width: 72 },
            { title: t('drivers.name'), dataIndex: 'fullName' },
            { title: 'Email', dataIndex: 'email' },
            { title: t('drivers.phone'), dataIndex: 'phone', render: (v) => v || '—' },
            ...(isAdmin ? [{
              title: t('branch'),
              dataIndex: 'storeId',
              render: (v: number) => storeMap[v] ? `${storeMap[v]} (#${v})` : `#${v}`,
            }] : []),
            {
              title: t('drivers.vehicle'),
              render: (_: unknown, r: ShipperAccount) => profiles[r.id]?.vehiclePlate || '—',
            },
            {
              title: t('drivers.presence'),
              render: (_: unknown, r: ShipperAccount) => {
                const st = profiles[r.id]?.onlineStatus || 'OFFLINE';
                const meta = PRESENCE_META[st];
                return <Tag color={meta?.color ?? 'default'}>{meta ? t(meta.labelKey) : st}</Tag>;
              },
            },
            {
              title: t('drivers.activeOrders'),
              render: (_: unknown, r: ShipperAccount) => profiles[r.id]?.activeOrderCount ?? 0,
            },
            {
              title: t('drivers.accountStatus'),
              dataIndex: 'status',
              render: (v: string) => <Tag color={v === 'ACTIVE' ? 'success' : 'error'}>{v}</Tag>,
            },
            {
              title: t('drivers.actions'),
              render: (_: unknown, r: ShipperAccount) => (
                <Space>
                  <Button
                    size="small"
                    icon={r.status === 'ACTIVE' ? <LockOutlined /> : <UnlockOutlined />}
                    danger={r.status === 'ACTIVE'}
                    onClick={() => void toggleLock(r)}
                  >
                    {r.status === 'ACTIVE' ? t('drivers.lock') : t('drivers.unlock')}
                  </Button>
                  <Button size="small" icon={<KeyOutlined />} onClick={() => setResetTarget(r)}>
                    {t('drivers.resetPassword')}
                  </Button>
                </Space>
              ),
            },
          ]}
        />
      </Card>

      <Modal
        title={t('drivers.create')}
        open={createOpen}
        onCancel={() => setCreateOpen(false)}
        onOk={() => createForm.submit()}
        confirmLoading={busy}
        destroyOnHidden
      >
        <Form form={createForm} layout="vertical" onFinish={(v) => void handleCreate(v)}>
          <Form.Item name="fullName" label={t('drivers.name')} rules={[{ required: true }]}><Input /></Form.Item>
          <Form.Item name="email" label="Email" rules={[{ required: true, type: 'email' }]}><Input /></Form.Item>
          <Form.Item name="phone" label={t('drivers.phone')} rules={[{ required: true }]}><Input placeholder="0901234567" /></Form.Item>
          <Form.Item
            name="password"
            label={t('drivers.password')}
            rules={[{ required: true, pattern: /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{8,72}$/, message: t('drivers.passwordRule') }]}
          >
            <Input.Password />
          </Form.Item>
          {isAdmin && (
            <Form.Item name="storeId" label={t('branch')} rules={[{ required: true, message: t('drivers.branchRequired') }]}>
              <Select
                showSearch
                optionFilterProp="label"
                placeholder={t('drivers.branchPlaceholder')}
                options={stores.map((s) => ({
                  value: s.id,
                  label: `${s.name} (#${s.id})`,
                }))}
              />
            </Form.Item>
          )}
        </Form>
      </Modal>

      <Modal
        title={`${t('drivers.resetPassword')} — ${resetTarget?.fullName ?? ''}`}
        open={Boolean(resetTarget)}
        onCancel={() => setResetTarget(null)}
        onOk={() => resetForm.submit()}
        confirmLoading={busy}
        destroyOnHidden
      >
        <Form form={resetForm} layout="vertical" onFinish={(v) => void handleReset(v)}>
          <Form.Item
            name="newPassword"
            label={t('drivers.password')}
            rules={[{ required: true, pattern: /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{8,72}$/, message: t('drivers.passwordRule') }]}
          >
            <Input.Password />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
};
