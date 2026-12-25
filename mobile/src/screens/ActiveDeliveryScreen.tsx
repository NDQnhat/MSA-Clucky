import React, { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Image,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import MapView, { Marker, Polyline } from 'react-native-maps';
import { Ionicons } from '@expo/vector-icons';
import { FailureModal } from '../components/FailureModal';
import { StatusPill } from '../components/StatusPill';
import { driverShippingApi } from '../lib/api';
import { getCurrentFix, setTrackedOrderId, startTracking } from '../lib/location';
import type { DriverShipment } from '../lib/types';
import { Clucky, formatVnd } from '../theme/clucky';

export function ActiveDeliveryScreen({
  initialShipment,
  onBack,
}: {
  initialShipment: DriverShipment;
  onBack: () => void;
}) {
  const [shipment, setShipment] = useState<DriverShipment>(initialShipment);
  const [driverPos, setDriverPos] = useState<{ lat: number; lng: number; heading?: number | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploadingPod, setUploadingPod] = useState(false);
  const [failOpen, setFailOpen] = useState(false);
  const [gpsBanner, setGpsBanner] = useState('Đang khởi động định vị GPS...');

  useEffect(() => {
    setTrackedOrderId(shipment.orderId);
    let mounted = true;
    (async () => {
      const res = await startTracking((coords) => {
        if (mounted) setDriverPos(coords);
      });
      if (!mounted) return;
      if (!res.ok) setGpsBanner(res.message || 'Chưa có quyền GPS');
      else setGpsBanner(res.background ? 'Đang gửi GPS realtime (hỗ trợ nền)' : 'Đang gửi GPS realtime');
    })();
    return () => {
      mounted = false;
    };
  }, [shipment.orderId]);

  const routeCoords = useMemo(() => {
    if (!shipment.routeGeometry?.coordinates) return [];
    return shipment.routeGeometry.coordinates
      .filter((p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]))
      .map(([lng, lat]) => ({ latitude: lat, longitude: lng }));
  }, [shipment.routeGeometry]);

  const region = useMemo(() => {
    const target = driverPos ?? shipment.storeLocation ?? shipment.customerLocation;
    return {
      latitude: target?.lat ?? 10.7769,
      longitude: target?.lng ?? 106.7009,
      latitudeDelta: 0.03,
      longitudeDelta: 0.03,
    };
  }, [driverPos, shipment.storeLocation, shipment.customerLocation]);

  const refresh = async () => {
    try {
      const fresh = await driverShippingApi.shipment(shipment.orderId);
      setShipment(fresh);
    } catch {
      // Keep current snapshot on transient error.
    }
  };

  const openGoogleMaps = () => {
    const target = shipment.status === 'SHIPPING' ? shipment.customerLocation : shipment.storeLocation;
    const url = target
      ? `https://www.google.com/maps/dir/?api=1&destination=${target.lat},${target.lng}&travelmode=two-wheeler`
      : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(shipment.address)}`;
    void Linking.openURL(url);
  };

  const callCustomer = () => {
    if (shipment.phone) void Linking.openURL(`tel:${shipment.phone}`);
  };

  const handleArrivedStore = async () => {
    setBusy(true);
    try {
      const fix = driverPos ?? (await getCurrentFix());
      const updated = await driverShippingApi.arrivedStore(shipment.orderId, shipment.version, fix?.lat, fix?.lng);
      setShipment(updated);
    } catch (e: any) {
      Alert.alert('Lỗi', e?.message || 'Không thể cập nhật trạng thái.');
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const handlePickup = async () => {
    setBusy(true);
    try {
      const fix = driverPos ?? (await getCurrentFix());
      const updated = await driverShippingApi.pickup(shipment.orderId, shipment.version, fix?.lat, fix?.lng);
      setShipment(updated);
    } catch (e: any) {
      Alert.alert('Lỗi', e?.message || 'Không thể xác nhận lấy món.');
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const pickProof = async (useCamera: boolean) => {
    const perm = useCamera
      ? await ImagePicker.requestCameraPermissionsAsync()
      : await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (perm.status !== 'granted') {
      Alert.alert('Thiếu quyền', useCamera ? 'Vui lòng cấp quyền camera.' : 'Vui lòng cấp quyền thư viện ảnh.');
      return;
    }
    const result = useCamera
      ? await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 0.7 })
      : await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 0.7 });
    if (result.canceled || !result.assets[0]) return;
    const asset = result.assets[0];
    setUploadingPod(true);
    try {
      const fix = driverPos ?? (await getCurrentFix());
      const mime = asset.mimeType || 'image/jpeg';
      const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg';
      await driverShippingApi.uploadProof(
        shipment.orderId,
        asset.uri,
        mime,
        asset.fileName || `pod-${shipment.orderId}.${ext}`,
        fix?.lat,
        fix?.lng,
      );
      await refresh();
      Alert.alert('Đã tải ảnh minh chứng', 'Ảnh giao hàng thật đã được lưu lên hệ thống.');
    } catch (e: any) {
      Alert.alert('Tải ảnh thất bại', e?.message || 'Vui lòng thử lại.');
    } finally {
      setUploadingPod(false);
    }
  };

  const handleDeliver = async () => {
    const needsCod = shipment.paymentMethod === 'COD' && shipment.paymentStatus === 'PENDING' && shipment.codAmount > 0;
    const doDeliver = async () => {
      setBusy(true);
      try {
        const fix = driverPos ?? (await getCurrentFix());
        const updated = await driverShippingApi.deliver(
          shipment.orderId,
          shipment.version,
          needsCod ? shipment.codAmount : undefined,
          fix?.lat,
          fix?.lng,
        );
        setShipment(updated);
        Alert.alert(
          'Giao hàng thành công!',
          needsCod
            ? `Đã ghi nhận thu ${formatVnd(shipment.codAmount)} COD. Vui lòng nộp về chi nhánh để đối soát.`
            : 'Đơn hàng đã hoàn tất.',
          [{ text: 'Về danh sách', onPress: onBack }],
        );
      } catch (e: any) {
        Alert.alert('Chưa thể hoàn tất', e?.message || 'Vui lòng chụp ảnh minh chứng trước.');
        await refresh();
      } finally {
        setBusy(false);
      }
    };

    if (needsCod) {
      Alert.alert(
        'Xác nhận đã thu COD',
        `Bạn xác nhận đã nhận đủ ${formatVnd(shipment.codAmount)} tiền mặt từ khách hàng?`,
        [
          { text: 'Chưa thu', style: 'cancel' },
          { text: 'Đã thu đủ & Giao xong', onPress: () => void doDeliver() },
        ],
      );
    } else {
      await doDeliver();
    }
  };

  const handleFail = async (reasonCode: string, note: string) => {
    setBusy(true);
    try {
      const fix = driverPos ?? (await getCurrentFix());
      const updated = await driverShippingApi.fail(shipment.orderId, shipment.version, reasonCode, note, fix?.lat, fix?.lng);
      setShipment(updated);
      setFailOpen(false);
      Alert.alert('Đã báo thất bại', 'Vui lòng mang món về chi nhánh để nhân viên xác nhận hoàn hàng.', [
        { text: 'Đóng', onPress: onBack },
      ]);
    } catch (e: any) {
      Alert.alert('Lỗi', e?.message || 'Không thể gửi báo cáo thất bại.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.root}>
      <View style={styles.topBar}>
        <Pressable onPress={onBack} style={styles.backBtn}>
          <Ionicons name="arrow-back" size={22} color={Clucky.creamLight} />
        </Pressable>
        <View style={{ flex: 1 }}>
          <Text style={styles.topTitle}>Đơn #{shipment.orderId}</Text>
          <Text style={styles.gpsLabel}>{gpsBanner}</Text>
        </View>
        <StatusPill value={shipment.phase || shipment.status} />
      </View>

      <View style={styles.mapWrap}>
        <MapView style={styles.map} initialRegion={region} showsUserLocation={false}>
          {routeCoords.length >= 2 && (
            <Polyline coordinates={routeCoords} strokeColor={Clucky.wineRed} strokeWidth={4} />
          )}
          {shipment.storeLocation && (
            <Marker
              coordinate={{ latitude: shipment.storeLocation.lat, longitude: shipment.storeLocation.lng }}
              title="Quán Clucky"
              pinColor={Clucky.success}
            />
          )}
          {shipment.customerLocation && (
            <Marker
              coordinate={{ latitude: shipment.customerLocation.lat, longitude: shipment.customerLocation.lng }}
              title={shipment.customerName}
              pinColor={Clucky.wineRed}
            />
          )}
          {driverPos && (
            <Marker
              coordinate={{ latitude: driverPos.lat, longitude: driverPos.lng }}
              title="Vị trí của bạn"
              pinColor={Clucky.info}
            />
          )}
        </MapView>
      </View>

      <ScrollView contentContainerStyle={styles.sheet}>
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Người nhận</Text>
          <Text style={styles.name}>{shipment.customerName}</Text>
          <Text style={styles.addr}>{shipment.address}</Text>
          <View style={styles.quickRow}>
            <Pressable style={styles.quickBtn} onPress={callCustomer}>
              <Ionicons name="call" size={16} color={Clucky.success} />
              <Text style={styles.quickText}>{shipment.phone}</Text>
            </Pressable>
            <Pressable style={styles.quickBtn} onPress={openGoogleMaps}>
              <Ionicons name="navigate" size={16} color={Clucky.info} />
              <Text style={styles.quickText}>Google Maps</Text>
            </Pressable>
          </View>
          <View style={styles.payBox}>
            <Text style={styles.payLabel}>Thanh toán</Text>
            <Text style={styles.payValue}>
              {shipment.paymentMethod === 'COD' && shipment.paymentStatus === 'PENDING'
                ? `THU TIỀN MẶT COD: ${formatVnd(shipment.codAmount)}`
                : 'ĐÃ THANH TOÁN TRƯỚC — Không thu thêm'}
            </Text>
          </View>
          {shipment.routeIsFallback && (
            <Text style={styles.warnText}>Lưu ý: Đang hiển thị đường thẳng ước lượng (Mapbox chưa sẵn sàng).</Text>
          )}
        </View>

        {shipment.status === 'SHIPPING' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Ảnh minh chứng giao hàng (POD)</Text>
            {shipment.proof?.imageUrl ? (
              <Image source={{ uri: shipment.proof.imageUrl }} style={styles.podImg} />
            ) : (
              <Text style={styles.addr}>Bắt buộc chụp/tải ảnh trước khi bấm hoàn tất giao hàng.</Text>
            )}
            <View style={styles.quickRow}>
              <Pressable style={styles.secondaryBtn} disabled={uploadingPod} onPress={() => void pickProof(true)}>
                <Ionicons name="camera" size={18} color={Clucky.espresso} />
                <Text style={styles.secondaryText}>{uploadingPod ? 'Đang tải...' : 'Chụp ảnh'}</Text>
              </Pressable>
              <Pressable style={styles.secondaryBtn} disabled={uploadingPod} onPress={() => void pickProof(false)}>
                <Ionicons name="images" size={18} color={Clucky.espresso} />
                <Text style={styles.secondaryText}>Chọn thư viện</Text>
              </Pressable>
            </View>
          </View>
        )}

        {shipment.phase === 'ASSIGNED' && (
          <Pressable style={[styles.primaryBtn, busy && styles.disabled]} disabled={busy} onPress={() => void handleArrivedStore()}>
            <Text style={styles.primaryText}>Tôi đã tới quán Clucky</Text>
          </Pressable>
        )}

        {(shipment.phase === 'ASSIGNED' || shipment.phase === 'ARRIVED_STORE') && (
          <Pressable style={[styles.goldBtn, busy && styles.disabled]} disabled={busy} onPress={() => void handlePickup()}>
            <Text style={styles.goldText}>Đã lấy món & Bắt đầu giao</Text>
          </Pressable>
        )}

        {shipment.status === 'SHIPPING' && (
          <Pressable
            style={[styles.successBtn, (busy || !shipment.proof?.imageUrl) && styles.disabled]}
            disabled={busy || !shipment.proof?.imageUrl}
            onPress={() => void handleDeliver()}
          >
            <Text style={styles.primaryText}>
              {shipment.paymentMethod === 'COD' && shipment.paymentStatus === 'PENDING'
                ? `Đã thu ${formatVnd(shipment.codAmount)} & Hoàn tất giao`
                : 'Hoàn tất giao hàng'}
            </Text>
          </Pressable>
        )}

        {['ASSIGNED', 'PICKED_UP', 'SHIPPING'].includes(shipment.status) && (
          <Pressable style={styles.dangerOutline} onPress={() => setFailOpen(true)}>
            <Text style={styles.dangerText}>Báo giao hàng thất bại</Text>
          </Pressable>
        )}
      </ScrollView>

      <FailureModal
        visible={failOpen}
        busy={busy}
        onCancel={() => setFailOpen(false)}
        onConfirm={(code, note) => void handleFail(code, note)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: Clucky.cream },
  topBar: {
    backgroundColor: Clucky.espresso,
    paddingHorizontal: 14,
    paddingVertical: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  backBtn: { padding: 6 },
  topTitle: { color: Clucky.creamLight, fontSize: 17, fontWeight: '800' },
  gpsLabel: { color: '#7AE3A3', fontSize: 11 },
  mapWrap: { height: 220, width: '100%' },
  map: { flex: 1 },
  sheet: { padding: 14, paddingBottom: 32, gap: 12 },
  card: {
    backgroundColor: Clucky.white,
    borderRadius: 18,
    padding: 16,
    borderWidth: 1,
    borderColor: Clucky.border,
  },
  cardTitle: { fontSize: 13, fontWeight: '800', color: Clucky.muted, textTransform: 'uppercase', marginBottom: 6 },
  name: { fontSize: 18, fontWeight: '800', color: Clucky.espresso },
  addr: { fontSize: 14, color: Clucky.espresso, marginTop: 4, lineHeight: 20 },
  quickRow: { flexDirection: 'row', gap: 10, marginTop: 12 },
  quickBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 10,
    borderRadius: 12,
    backgroundColor: Clucky.cream,
  },
  quickText: { fontSize: 13, fontWeight: '700', color: Clucky.espresso },
  payBox: {
    marginTop: 12,
    backgroundColor: '#FDF1F1',
    borderRadius: 12,
    padding: 12,
    borderLeftWidth: 4,
    borderLeftColor: Clucky.wineRed,
  },
  payLabel: { fontSize: 11, color: Clucky.muted, fontWeight: '700' },
  payValue: { fontSize: 14, color: Clucky.wineRed, fontWeight: '800', marginTop: 2 },
  warnText: { marginTop: 8, fontSize: 12, color: Clucky.warning },
  podImg: { width: '100%', height: 180, borderRadius: 12, marginTop: 8, backgroundColor: Clucky.cream },
  secondaryBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 11,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: Clucky.espresso,
    backgroundColor: Clucky.creamLight,
  },
  secondaryText: { fontSize: 13, fontWeight: '700', color: Clucky.espresso },
  primaryBtn: { backgroundColor: Clucky.wineRed, paddingVertical: 15, borderRadius: 14, alignItems: 'center' },
  primaryText: { color: Clucky.white, fontSize: 15, fontWeight: '800' },
  goldBtn: { backgroundColor: Clucky.gold, paddingVertical: 15, borderRadius: 14, alignItems: 'center' },
  goldText: { color: Clucky.espresso, fontSize: 15, fontWeight: '800' },
  successBtn: { backgroundColor: Clucky.success, paddingVertical: 15, borderRadius: 14, alignItems: 'center' },
  dangerOutline: {
    borderWidth: 1.5,
    borderColor: Clucky.danger,
    paddingVertical: 13,
    borderRadius: 14,
    alignItems: 'center',
  },
  dangerText: { color: Clucky.danger, fontSize: 14, fontWeight: '800' },
  disabled: { opacity: 0.5 },
});
