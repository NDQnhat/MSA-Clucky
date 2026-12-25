import React, { useEffect, useState } from 'react';
import {
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { driverAuthApi, driverShippingApi, saveApiUrl } from '../lib/api';
import { useAuth } from '../lib/auth';
import type { DriverShipment } from '../lib/types';
import { Clucky, formatShortTime } from '../theme/clucky';
import { StatusPill } from '../components/StatusPill';

export function ProfileScreen() {
  const { user, logout, apiUrl, setApiUrlState } = useAuth();
  const [plate, setPlate] = useState('');
  const [phone, setPhone] = useState(user?.phone || '');
  const [history, setHistory] = useState<DriverShipment[]>([]);
  const [curPw, setCurPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [serverDraft, setServerDraft] = useState(apiUrl);

  useEffect(() => {
    void (async () => {
      try {
        const [p, h] = await Promise.all([
          driverShippingApi.profile(),
          driverShippingApi.history(15),
        ]);
        setPlate(p.vehiclePlate || '');
        if (p.phone) setPhone(p.phone);
        setHistory(h);
      } catch {
        // Ignore initial transient error.
      }
    })();
  }, []);

  const saveVehicle = async () => {
    try {
      await driverShippingApi.updateProfile({
        fullName: user?.fullName,
        phone: phone.trim() || undefined,
        vehiclePlate: plate.trim() || undefined,
      });
      Alert.alert('Đã lưu', 'Thông tin phương tiện đã được cập nhật.');
    } catch (e: any) {
      Alert.alert('Lỗi', e?.message || 'Không thể lưu thông tin.');
    }
  };

  const changePw = async () => {
    if (!curPw || !newPw) return;
    try {
      await driverAuthApi.changePassword(curPw, newPw);
      Alert.alert('Thành công', 'Đã đổi mật khẩu. Vui lòng đăng nhập lại.', [
        { text: 'OK', onPress: () => void logout() },
      ]);
    } catch (e: any) {
      Alert.alert('Lỗi', e?.message || 'Mật khẩu mới cần ≥8 ký tự gồm chữ hoa, thường và số.');
    }
  };

  const saveServer = async () => {
    try {
      const saved = await saveApiUrl(serverDraft);
      setApiUrlState(saved);
      Alert.alert('Đã cập nhật', `Gateway URL: ${saved}`);
    } catch (e: any) {
      Alert.alert('Lỗi', e?.message || 'URL không hợp lệ.');
    }
  };

  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.content}>
      <View style={styles.heroCard}>
        <Text style={styles.name}>{user?.fullName}</Text>
        <Text style={styles.meta}>{user?.email} · Chi nhánh #{user?.storeId}</Text>
      </View>

      <View style={styles.card}>
        <Text style={styles.sectionTitle}>Thông tin phương tiện</Text>
        <Text style={styles.label}>Số điện thoại</Text>
        <TextInput style={styles.input} value={phone} onChangeText={setPhone} keyboardType="phone-pad" />
        <Text style={styles.label}>Biển số xe</Text>
        <TextInput style={styles.input} value={plate} onChangeText={setPlate} autoCapitalize="characters" placeholder="59X1-123.45" />
        <Pressable style={styles.primaryBtn} onPress={() => void saveVehicle()}>
          <Text style={styles.primaryText}>Lưu thông tin</Text>
        </Pressable>
      </View>

      <View style={styles.card}>
        <Text style={styles.sectionTitle}>Đổi mật khẩu</Text>
        <TextInput style={styles.input} secureTextEntry placeholder="Mật khẩu hiện tại" value={curPw} onChangeText={setCurPw} />
        <TextInput style={[styles.input, { marginTop: 10 }]} secureTextEntry placeholder="Mật khẩu mới (hoa/thường/số)" value={newPw} onChangeText={setNewPw} />
        <Pressable style={styles.secondaryBtn} onPress={() => void changePw()}>
          <Text style={styles.secondaryText}>Cập nhật mật khẩu</Text>
        </Pressable>
      </View>

      <View style={styles.card}>
        <Text style={styles.sectionTitle}>Máy chủ API</Text>
        <TextInput style={styles.input} value={serverDraft} onChangeText={setServerDraft} autoCapitalize="none" />
        <Pressable style={styles.secondaryBtn} onPress={() => void saveServer()}>
          <Text style={styles.secondaryText}>Lưu URL Gateway</Text>
        </Pressable>
      </View>

      <View style={styles.card}>
        <Text style={styles.sectionTitle}>Lịch sử gần đây ({history.length})</Text>
        {history.length === 0 ? (
          <Text style={styles.metaDark}>Chưa có chuyến giao nào hoàn tất.</Text>
        ) : (
          history.map((item) => (
            <View key={item.orderId} style={styles.histRow}>
              <View>
                <Text style={styles.histOrder}>Đơn #{item.orderId}</Text>
                <Text style={styles.metaDark}>{formatShortTime(item.deliveredAt || item.failedAt || item.updatedAt)}</Text>
              </View>
              <StatusPill value={item.status} />
            </View>
          ))
        )}
      </View>

      <Pressable style={styles.logoutBtn} onPress={() => void logout()}>
        <Text style={styles.logoutText}>Đăng xuất</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: Clucky.cream },
  content: { padding: 14, paddingBottom: 32, gap: 12 },
  heroCard: { backgroundColor: Clucky.espresso, borderRadius: 20, padding: 18 },
  name: { fontSize: 20, fontWeight: '800', color: Clucky.creamLight },
  meta: { fontSize: 13, color: Clucky.gold, marginTop: 4 },
  metaDark: { fontSize: 12, color: Clucky.muted },
  card: { backgroundColor: Clucky.white, borderRadius: 16, padding: 16, borderWidth: 1, borderColor: Clucky.border },
  sectionTitle: { fontSize: 15, fontWeight: '800', color: Clucky.espresso, marginBottom: 10 },
  label: { fontSize: 12, fontWeight: '700', color: Clucky.muted, marginBottom: 4, marginTop: 6 },
  input: {
    borderWidth: 1,
    borderColor: Clucky.border,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    backgroundColor: Clucky.creamLight,
    color: Clucky.espresso,
  },
  primaryBtn: { backgroundColor: Clucky.wineRed, paddingVertical: 12, borderRadius: 12, alignItems: 'center', marginTop: 12 },
  primaryText: { color: Clucky.white, fontWeight: '800' },
  secondaryBtn: { borderWidth: 1, borderColor: Clucky.espresso, paddingVertical: 11, borderRadius: 12, alignItems: 'center', marginTop: 10 },
  secondaryText: { color: Clucky.espresso, fontWeight: '700' },
  histRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 8, borderTopWidth: 1, borderTopColor: Clucky.border },
  histOrder: { fontSize: 14, fontWeight: '700', color: Clucky.espresso },
  logoutBtn: { backgroundColor: Clucky.dangerSoft, paddingVertical: 14, borderRadius: 14, alignItems: 'center' },
  logoutText: { color: Clucky.danger, fontWeight: '800', fontSize: 15 },
});
