import React, { useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { AuthProvider, useAuth } from './src/lib/auth';
import type { DriverShipment } from './src/lib/types';
import { ActiveDeliveryScreen } from './src/screens/ActiveDeliveryScreen';
import { CodScreen } from './src/screens/CodScreen';
import { LoginScreen } from './src/screens/LoginScreen';
import { OrdersScreen } from './src/screens/OrdersScreen';
import { ProfileScreen } from './src/screens/ProfileScreen';
import { Clucky } from './src/theme/clucky';

type Tab = 'orders' | 'cod' | 'profile';

function DriverShell() {
  const { user, loading } = useAuth();
  const [tab, setTab] = useState<Tab>('orders');
  const [selectedDelivery, setSelectedDelivery] = useState<DriverShipment | null>(null);

  if (loading) {
    return (
      <View style={styles.splash}>
        <ActivityIndicator size="large" color={Clucky.gold} />
        <Text style={styles.splashText}>Đang khởi động Clucky Driver...</Text>
      </View>
    );
  }

  if (!user) {
    return <LoginScreen />;
  }

  if (selectedDelivery) {
    return (
      <SafeAreaView style={styles.safeDark} edges={['top', 'bottom']}>
        <ActiveDeliveryScreen
          initialShipment={selectedDelivery}
          onBack={() => setSelectedDelivery(null)}
        />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safeDark} edges={['top']}>
      <View style={styles.body}>
        {tab === 'orders' && <OrdersScreen onOpenDelivery={(s) => setSelectedDelivery(s)} />}
        {tab === 'cod' && <CodScreen />}
        {tab === 'profile' && <ProfileScreen />}
      </View>
      <SafeAreaView edges={['bottom']} style={styles.navWrap}>
        <View style={styles.navBar}>
          <Pressable style={styles.navItem} onPress={() => setTab('orders')}>
            <Ionicons name={tab === 'orders' ? 'bicycle' : 'bicycle-outline'} size={22} color={tab === 'orders' ? Clucky.wineRed : Clucky.muted} />
            <Text style={[styles.navText, tab === 'orders' && styles.navTextActive]}>Đơn hàng</Text>
          </Pressable>
          <Pressable style={styles.navItem} onPress={() => setTab('cod')}>
            <Ionicons name={tab === 'cod' ? 'cash' : 'cash-outline'} size={22} color={tab === 'cod' ? Clucky.wineRed : Clucky.muted} />
            <Text style={[styles.navText, tab === 'cod' && styles.navTextActive]}>Đối soát COD</Text>
          </Pressable>
          <Pressable style={styles.navItem} onPress={() => setTab('profile')}>
            <Ionicons name={tab === 'profile' ? 'person' : 'person-outline'} size={22} color={tab === 'profile' ? Clucky.wineRed : Clucky.muted} />
            <Text style={[styles.navText, tab === 'profile' && styles.navTextActive]}>Tài khoản</Text>
          </Pressable>
        </View>
      </SafeAreaView>
    </SafeAreaView>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      <AuthProvider>
        <DriverShell />
      </AuthProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  splash: { flex: 1, backgroundColor: Clucky.espresso, justifyContent: 'center', alignItems: 'center', gap: 12 },
  splashText: { color: Clucky.cream, fontSize: 14, fontWeight: '600' },
  safeDark: { flex: 1, backgroundColor: Clucky.espresso },
  body: { flex: 1, backgroundColor: Clucky.cream },
  navWrap: { backgroundColor: Clucky.white, borderTopWidth: 1, borderTopColor: Clucky.border },
  navBar: { flexDirection: 'row', paddingVertical: 8 },
  navItem: { flex: 1, alignItems: 'center', gap: 2 },
  navText: { fontSize: 11, fontWeight: '600', color: Clucky.muted },
  navTextActive: { color: Clucky.wineRed, fontWeight: '800' },
});
