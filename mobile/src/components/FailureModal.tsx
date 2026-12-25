import React, { useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Clucky, FAILURE_REASONS } from '../theme/clucky';

export function FailureModal({
  visible,
  busy,
  onCancel,
  onConfirm,
}: {
  visible: boolean;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (reasonCode: string, note: string) => void;
}) {
  const [reason, setReason] = useState<string>('');
  const [note, setNote] = useState('');
  const canSubmit = Boolean(reason) && (reason !== 'OTHER' || note.trim().length > 0) && !busy;

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onCancel}>
      <View style={styles.backdrop}>
        <View style={styles.sheet}>
          <Text style={styles.title}>Báo giao hàng thất bại</Text>
          <Text style={styles.sub}>Chọn lý do chính xác để chi nhánh tiếp nhận xử lý hoàn hàng.</Text>
          <ScrollView style={styles.list}>
            {FAILURE_REASONS.map((item) => {
              const selected = reason === item.code;
              return (
                <Pressable
                  key={item.code}
                  style={[styles.option, selected && styles.optionSelected]}
                  onPress={() => setReason(item.code)}
                >
                  <Text style={[styles.optionText, selected && styles.optionTextSelected]}>
                    {selected ? '● ' : '○ '}{item.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
          <TextInput
            style={styles.input}
            placeholder={reason === 'OTHER' ? 'Ghi chú lý do (bắt buộc)' : 'Ghi chú thêm (tùy chọn)'}
            placeholderTextColor={Clucky.muted}
            value={note}
            onChangeText={setNote}
            multiline
            maxLength={1000}
          />
          <View style={styles.row}>
            <Pressable style={[styles.btn, styles.cancelBtn]} onPress={onCancel} disabled={busy}>
              <Text style={styles.cancelText}>Quay lại</Text>
            </Pressable>
            <Pressable
              style={[styles.btn, styles.confirmBtn, !canSubmit && styles.btnDisabled]}
              disabled={!canSubmit}
              onPress={() => onConfirm(reason, note.trim())}
            >
              <Text style={styles.confirmText}>{busy ? 'Đang gửi...' : 'Xác nhận thất bại'}</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(22,16,13,0.55)',
    justifyContent: 'flex-end',
  },
  sheet: {
    backgroundColor: Clucky.creamLight,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    padding: 20,
    maxHeight: '88%',
  },
  title: { fontSize: 20, fontWeight: '800', color: Clucky.espresso },
  sub: { fontSize: 13, color: Clucky.muted, marginTop: 4, marginBottom: 12 },
  list: { maxHeight: 260, marginBottom: 12 },
  option: {
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: Clucky.border,
    backgroundColor: Clucky.white,
    marginBottom: 8,
  },
  optionSelected: { borderColor: Clucky.wineRed, backgroundColor: '#FDF1F1' },
  optionText: { fontSize: 14, color: Clucky.espresso, fontWeight: '500' },
  optionTextSelected: { color: Clucky.wineRed, fontWeight: '700' },
  input: {
    borderWidth: 1,
    borderColor: Clucky.border,
    borderRadius: 12,
    backgroundColor: Clucky.white,
    padding: 12,
    minHeight: 72,
    textAlignVertical: 'top',
    color: Clucky.espresso,
    marginBottom: 14,
  },
  row: { flexDirection: 'row', gap: 10 },
  btn: { flex: 1, paddingVertical: 14, borderRadius: 14, alignItems: 'center' },
  cancelBtn: { backgroundColor: '#ECE8E1' },
  cancelText: { color: Clucky.espresso, fontWeight: '700' },
  confirmBtn: { backgroundColor: Clucky.danger },
  confirmText: { color: Clucky.white, fontWeight: '700' },
  btnDisabled: { opacity: 0.45 },
});
