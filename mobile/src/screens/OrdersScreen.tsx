import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StatusPill } from '../components/StatusPill';
import { driverShippingApi } from '../lib/api';
import { useAuth } from '../lib/auth';
import { getCurrentFix, setTrackedOrderId, startTracking, stopTracking } from '../lib/location';
import type { AvailableOrderSummary, DriverProfile, DriverShipment } from '../lib/types';
import { Clucky, formatShortTime, formatVnd } from '../theme/clucky';

export function OrdersScreen({
  onOpenDelivery,
}: {
  onOpenDelivery: (shipment: DriverShipment) => void;
}) {
  const { user } = useAuth();
  const [profile, setProfile] = useState<DriverProfile | null>(null);
  const [available, setAvailable] = useState<AvailableOrderSummary[]>([]);
  const [active, setActive] = useState<DriverShipment[]>([]);
  const [tab, setTab] = useState<'available' | 'active'>('available');
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [togglingOnline, setTogglingOnline] = useState(false);
  const [optimisticOnline, setOptimisticOnline] = useState<boolean | null>(null);
  const [gpsStatus, setGpsStatus] = useState('');
  const [error, setError] = useState('');
  const toggleSeqRef = useRef(0);

  const loadAll = useCallback(async () => {
    try {
      const [p, avail, act] = await Promise.all([
        driverShippingApi.profile(),
        driverShippingApi.availableOrders(),
        driverShippingApi.activeShipments(),
      ]);
      setProfile(p);
      setAvailable(avail);
      setActive(act);
      setTrackedOrderId(act.find((s) => s.status === 'SHIPPING')?.orderId ?? act[0]?.orderId);
      setError('');
    } catch (e: any) {
      setError(e?.message || 'Không thể tải danh sách đơn.');
    }
  }, []);

  useEffect(() => {
    void loadAll();
    const timer = setInterval(() => void loadAll(), 5000);
    return () => clearInterval(timer);
  }, [loadAll]);

  const onRefresh = async () => {
    setRefreshing(true);
    await loadAll();
    setRefreshing(false);
  };

  const toggleOnline = async (nextOnline: boolean) => {
    if (togglingOnline) return;
    const seq = ++toggleSeqRef.current;
    setTogglingOnline(true);
    setOptimisticOnline(nextOnline);
    try {
      if (nextOnline) {
        setGpsStatus('Đang kết nối GPS...');
        const fix = await getCurrentFix(1500);
        const updated = await driverShippingApi.setStatus('AVAILABLE', fix?.lat, fix?.lng);
        if (toggleSeqRef.current === seq) {
          setProfile(updated);
          setOptimisticOnline(null);
        }
        void startTracking()
          .then((tracking) => {
            if (toggleSeqRef.current !== seq) return;
            if (!tracking.ok) {
              setGpsStatus('Chưa có quyền GPS');
              Alert.alert('Thiếu quyền vị trí', tracking.message || 'Vui lòng cấp quyền GPS.');
            } else {
              setGpsStatus(
                tracking.background ? 'GPS nền đang bật' : 'GPS đang bật (giữ màn hình mở)',
              );
            }
          })
          .catch(() => {
            if (toggleSeqRef.current === seq) {
              setGpsStatus('Không thể bật GPS nền');
            }
          });
      } else {
        setGpsStatus('');
        const [updated] = await Promise.all([
          driverShippingApi.setStatus('OFFLINE'),
          stopTracking(),
        ]);
        if (toggleSeqRef.current === seq) {
          setProfile(updated);
          setOptimisticOnline(null);
        }
      }
    } catch (e: any) {
      if (toggleSeqRef.current === seq) {
        setOptimisticOnline(null);
        if (nextOnline) {
          setGpsStatus('');
        }
      }
      Alert.alert('Không thể đổi trạng thái', e?.message || 'Vui lòng thử lại.');
    } finally {
      if (toggleSeqRef.current === seq) {
        setTogglingOnline(false);
      }
    }
  };

  const acceptOrder = async (orderId: number) => {
    setBusyId(orderId);
    try {
      const shipment = await driverShippingApi.accept(orderId);
      setTrackedOrderId(shipment.orderId);
      void startTracking().catch(() => {});
      await loadAll();
      setTab('active');
      onOpenDelivery(shipment);
    } catch (e: any) {
      Alert.alert('Không thể nhận đơn', e?.message || 'Đơn hàng có thể đã được tài xế khác nhận.');
      await loadAll();
    } finally {
      setBusyId(null);
    }
  };

  const isOnline =
    optimisticOnline ??
    (profile?.onlineStatus === 'AVAILABLE' || profile?.onlineStatus === 'BUSY');
  const displayName =
    profile?.fullName && !/^Tài xế #\d+$/.test(profile.fullName.trim())
      ? profile.fullName
      : user?.fullName || profile?.fullName || 'Tài xế Clucky';

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <View style={styles.headerRow}>
          <View style={{ flex: 1 }}>
            <Text style={styles.hello}>{displayName}</Text>
            <Text style={styles.branch}>Chi nhánh #{profile?.storeId ?? '—'} · Đang giao {active.length}/{profile?.maxConcurrentOrders ?? 3}</Text>
          </View>
          <StatusPill value={profile?.onlineStatus || 'OFFLINE'} />
        </View>
        <View style={styles.toggleRow}>
          <View>
            <Text style={styles.toggleTitle}>{isOnline ? 'Đang bật nhận đơn' : 'Đang tạm nghỉ'}</Text>
            {gpsStatus ? <Text style={styles.gpsText}>{gpsStatus}</Text> : null}
          </View>
          <Switch
            value={isOnline}
            disabled={togglingOnline}
            onValueChange={(v) => void toggleOnline(v)}
            trackColor={{ false: '#554A44', true: Clucky.success }}
            thumbColor={Clucky.creamLight}
          />
        </View>
      </View>

      <View style={styles.tabs}>
        <Pressable
          style={[styles.tab, tab === 'available' && styles.tabActive]}
          onPress={() => setTab('available')}
        >
          <Text style={[styles.tabText, tab === 'available' && styles.tabTextActive]}>
            Đơn chờ nhận ({available.length})
          </Text>
        </Pressable>
        <Pressable
          style={[styles.tab, tab === 'active' && styles.tabActive]}
          onPress={() => setTab('active')}
        >
          <Text style={[styles.tabText, tab === 'active' && styles.tabTextActive]}>
            Đang giao ({active.length})
          </Text>
        </Pressable>
      </View>

      <ScrollView
        contentContainerStyle={styles.list}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void onRefresh()} />}
      >
        {error ? <Text style={styles.error}>{error}</Text> : null}

        {tab === 'available' ? (
          available.length === 0 ? (
            <View style={styles.empty}>
              <Ionicons name="bicycle-outline" size={44} color={Clucky.muted} />
              <Text style={styles.emptyTitle}>Chưa có đơn READY nào</Text>
              <Text style={styles.emptySub}>Kéo xuống để làm mới. Đơn mới tại chi nhánh sẽ tự động hiện tại đây.</Text>
            </View>
          ) : (
            available.map((item) => (
              <View key={item.orderId} style={styles.card}>
                <View style={styles.cardTop}>
                  <Text style={styles.orderCode}>{item.orderCode || `Đơn #${item.orderId}`}</Text>
                  <View style={[styles.payBadge, item.paymentMethod === 'COD' ? styles.payBadgeCod : styles.payBadgePrepaid]}>
                    <Text style={[styles.payBadgeText, item.paymentMethod === 'COD' ? styles.payBadgeCodText : styles.payBadgePrepaidText]}>
                      {item.paymentMethod === 'COD' ? 'Thu COD' : 'Đã TT trước'}
                    </Text>
                  </View>
                </View>
                <View style={styles.metaRow}>
                  <Ionicons name="location-outline" size={16} color={Clucky.wineRed} />
                  <Text style={styles.metaText}>{item.maskedArea || 'Khu vực giao hàng'}</Text>
                </View>
                <View style={styles.statsRow}>
                  <View>
                    <Text style={styles.statLabel}>Thanh toán</Text>
                    <Text style={styles.statValue}>
                      {item.paymentMethod === 'COD' ? `Thu COD ${formatVnd(item.codAmount)}` : 'Đã thanh toán trước'}
                    </Text>
                  </View>
                  <View style={{ alignItems: 'flex-end' }}>
                    <Text style={styles.statLabel}>Phí giao · Sẵn sàng</Text>
                    <Text style={styles.statValue}>{formatVnd(item.fee)} · {formatShortTime(item.readyAt)}</Text>
                  </View>
                </View>
                <Pressable
                  style={[styles.acceptBtn, busyId === item.orderId && styles.disabled]}
                  disabled={busyId === item.orderId}
                  onPress={() => void acceptOrder(item.orderId)}
                >
                  <Text style={styles.acceptText}>
                    {busyId === item.orderId ? 'Đang nhận đơn...' : 'Nhận đơn giao ngay'}
                  </Text>
                </Pressable>
              </View>
            ))
          )
        ) : active.length === 0 ? (
          <View style={styles.empty}>
            <Ionicons name="cube-outline" size={44} color={Clucky.muted} />
            <Text style={styles.emptyTitle}>Bạn chưa có chuyến nào đang chạy</Text>
            <Text style={styles.emptySub}>Chuyển sang tab “Đơn chờ nhận” để nhận đơn.</Text>
          </View>
        ) : (
          active.map((shipment) => (
            <Pressable key={shipment.orderId} style={styles.card} onPress={() => onOpenDelivery(shipment)}>
              <View style={styles.cardTop}>
                <Text style={styles.orderCode}>Đơn #{shipment.orderId}</Text>
                <StatusPill value={shipment.phase || shipment.status} />
              </View>
              <Text style={styles.customerName}>{shipment.customerName} · {shipment.phone}</Text>
              <Text style={styles.address}>{shipment.address}</Text>
              <View style={styles.activeFooter}>
                <Text style={styles.codTag}>
                  {shipment.codAmount > 0 ? `COD: ${formatVnd(shipment.codAmount)}` : 'Đã thanh toán trước'}
                </Text>
                <Text style={styles.openText}>Mở bản đồ giao →</Text>
              </View>
            </Pressable>
          ))
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: Clucky.cream },
  header: {
    backgroundColor: Clucky.espresso,
    paddingHorizontal: 18,
    paddingTop: 14,
    paddingBottom: 16,
    borderBottomLeftRadius: 24,
    borderBottomRightRadius: 24,
  },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  hello: { color: Clucky.creamLight, fontSize: 20, fontWeight: '800' },
  branch: { color: Clucky.gold, fontSize: 13, marginTop: 2 },
  toggleRow: {
    marginTop: 14,
    backgroundColor: 'rgba(245,237,224,0.1)',
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  toggleTitle: { color: Clucky.creamLight, fontSize: 14, fontWeight: '700' },
  gpsText: { color: '#7AE3A3', fontSize: 11, marginTop: 2 },
  tabs: { flexDirection: 'row', padding: 14, gap: 10 },
  tab: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 12,
    backgroundColor: Clucky.white,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: Clucky.border,
  },
  tabActive: { backgroundColor: Clucky.wineRed, borderColor: Clucky.wineRed },
  tabText: { fontSize: 13, fontWeight: '700', color: Clucky.espresso },
  tabTextActive: { color: Clucky.white },
  list: { paddingHorizontal: 14, paddingBottom: 24 },
  error: {
    backgroundColor: Clucky.dangerSoft,
    color: Clucky.danger,
    padding: 10,
    borderRadius: 12,
    marginBottom: 10,
    fontSize: 13,
  },
  empty: { alignItems: 'center', marginTop: 56, paddingHorizontal: 24 },
  emptyTitle: { fontSize: 17, fontWeight: '800', color: Clucky.espresso, marginTop: 12 },
  emptySub: { fontSize: 13, color: Clucky.muted, textAlign: 'center', marginTop: 6 },
  card: {
    backgroundColor: Clucky.white,
    borderRadius: 18,
    padding: 16,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: Clucky.border,
  },
  cardTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
  orderCode: { fontSize: 17, fontWeight: '800', color: Clucky.espresso },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 10 },
  metaText: { fontSize: 14, color: Clucky.espresso, flex: 1 },
  statsRow: { flexDirection: 'row', justifyContent: 'space-between', paddingTop: 10, borderTopWidth: 1, borderTopColor: Clucky.border },
  statLabel: { fontSize: 11, color: Clucky.muted },
  statValue: { fontSize: 13, fontWeight: '700', color: Clucky.espresso, marginTop: 2 },
  acceptBtn: {
    backgroundColor: Clucky.wineRed,
    paddingVertical: 13,
    borderRadius: 12,
    alignItems: 'center',
    marginTop: 12,
  },
  acceptText: { color: Clucky.white, fontWeight: '800', fontSize: 14 },
  disabled: { opacity: 0.6 },
  payBadge: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999 },
  payBadgeCod: { backgroundColor: Clucky.warningSoft },
  payBadgePrepaid: { backgroundColor: Clucky.successSoft },
  payBadgeText: { fontSize: 12, fontWeight: '700' },
  payBadgeCodText: { color: Clucky.warning },
  payBadgePrepaidText: { color: Clucky.success },
  customerName: { fontSize: 15, fontWeight: '700', color: Clucky.espresso },
  address: { fontSize: 13, color: Clucky.muted, marginTop: 4 },
  activeFooter: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 12, alignItems: 'center' },
  codTag: { fontSize: 13, fontWeight: '800', color: Clucky.wineRed },
  openText: { fontSize: 13, fontWeight: '700', color: Clucky.info },
});
