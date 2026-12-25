import React, { useState } from 'react';
import {
  Image,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { saveApiUrl } from '../lib/api';
import { useAuth } from '../lib/auth';
import { Clucky } from '../theme/clucky';

export function LoginScreen() {
  const { login, apiUrl, setApiUrlState } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [showServer, setShowServer] = useState(false);
  const [serverDraft, setServerDraft] = useState(apiUrl);

  const handleLogin = async () => {
    if (!email.trim() || !password) {
      setError('Vui lòng nhập đầy đủ email và mật khẩu.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await login(email.trim(), password);
    } catch (e: any) {
      setError(e?.message || 'Đăng nhập thất bại. Vui lòng kiểm tra tài khoản tài xế.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveServer = async () => {
    try {
      const saved = await saveApiUrl(serverDraft);
      setApiUrlState(saved);
      setShowServer(false);
      setError('');
    } catch (e: any) {
      setError(e?.message || 'URL không hợp lệ.');
    }
  };

  return (
    <KeyboardAvoidingView
      style={styles.root}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <View style={styles.hero}>
          <Image source={require('../../assets/logo_primary.png')} style={styles.logo} resizeMode="contain" />
          <Text style={styles.badge}>ỨNG DỤNG TÀI XẾ CHI NHÁNH</Text>
          <Text style={styles.tagline}>Clucky - Crispy Outside, Happy Inside</Text>
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Đăng nhập tài xế</Text>
          <Text style={styles.label}>Email hoặc SĐT</Text>
          <TextInput
            style={styles.input}
            placeholder="driver@clucky.vn"
            placeholderTextColor={Clucky.muted}
            autoCapitalize="none"
            keyboardType="email-address"
            value={email}
            onChangeText={setEmail}
          />
          <Text style={styles.label}>Mật khẩu</Text>
          <TextInput
            style={styles.input}
            placeholder="Nhập mật khẩu"
            placeholderTextColor={Clucky.muted}
            secureTextEntry
            value={password}
            onChangeText={setPassword}
          />

          {error ? <Text style={styles.error}>{error}</Text> : null}

          <Pressable
            style={[styles.primaryBtn, busy && styles.disabled]}
            onPress={() => void handleLogin()}
            disabled={busy}
          >
            <Text style={styles.primaryText}>{busy ? 'Đang đăng nhập...' : 'Đăng nhập'}</Text>
          </Pressable>

          <Pressable style={styles.linkBtn} onPress={() => { setServerDraft(apiUrl); setShowServer(!showServer); }}>
            <Text style={styles.linkText}>Máy chủ API: {apiUrl}</Text>
          </Pressable>

          {showServer && (
            <View style={styles.serverBox}>
              <Text style={styles.label}>Gateway URL (dev / MuMu)</Text>
              <TextInput
                style={styles.input}
                value={serverDraft}
                onChangeText={setServerDraft}
                autoCapitalize="none"
                placeholder="http://10.0.2.2:8080"
              />
              <Pressable style={styles.secondaryBtn} onPress={() => void handleSaveServer()}>
                <Text style={styles.secondaryText}>Lưu URL máy chủ</Text>
              </Pressable>
            </View>
          )}
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: Clucky.espresso },
  scroll: { flexGrow: 1, justifyContent: 'center', padding: 20 },
  hero: { alignItems: 'center', marginBottom: 24 },
  logo: { width: 170, height: 84, marginBottom: 8 },
  badge: {
    color: Clucky.espresso,
    backgroundColor: Clucky.gold,
    fontWeight: '800',
    fontSize: 11,
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: 999,
    letterSpacing: 0.6,
    marginBottom: 8,
  },
  tagline: { color: Clucky.cream, fontSize: 13, fontStyle: 'italic' },
  card: {
    backgroundColor: Clucky.creamLight,
    borderRadius: 24,
    padding: 22,
    borderWidth: 1,
    borderColor: Clucky.gold,
  },
  cardTitle: { fontSize: 22, fontWeight: '800', color: Clucky.espresso, marginBottom: 14 },
  label: { fontSize: 13, fontWeight: '700', color: Clucky.espresso, marginBottom: 6, marginTop: 10 },
  input: {
    backgroundColor: Clucky.white,
    borderWidth: 1,
    borderColor: Clucky.border,
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 15,
    color: Clucky.espresso,
  },
  error: {
    color: Clucky.danger,
    backgroundColor: Clucky.dangerSoft,
    padding: 10,
    borderRadius: 10,
    marginTop: 12,
    fontSize: 13,
    fontWeight: '600',
  },
  primaryBtn: {
    backgroundColor: Clucky.wineRed,
    paddingVertical: 15,
    borderRadius: 14,
    alignItems: 'center',
    marginTop: 18,
  },
  primaryText: { color: Clucky.white, fontSize: 16, fontWeight: '800' },
  disabled: { opacity: 0.6 },
  linkBtn: { marginTop: 16, alignItems: 'center' },
  linkText: { fontSize: 12, color: Clucky.muted, textDecorationLine: 'underline' },
  serverBox: { marginTop: 12, paddingTop: 12, borderTopWidth: 1, borderTopColor: Clucky.border },
  secondaryBtn: {
    marginTop: 10,
    borderWidth: 1,
    borderColor: Clucky.espresso,
    paddingVertical: 10,
    borderRadius: 12,
    alignItems: 'center',
  },
  secondaryText: { color: Clucky.espresso, fontWeight: '700' },
});
