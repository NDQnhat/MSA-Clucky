import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Clucky } from '../theme/clucky';

const PALETTE: Record<string, { bg: string; fg: string; label: string }> = {
  AVAILABLE: { bg: Clucky.successSoft, fg: Clucky.success, label: 'Đang trực' },
  BUSY: { bg: Clucky.warningSoft, fg: Clucky.warning, label: 'Đang bận' },
  OFFLINE: { bg: '#ECE8E1', fg: Clucky.muted, label: 'Ngoại tuyến' },
  CREATED: { bg: Clucky.warningSoft, fg: Clucky.warning, label: 'Chờ nhận' },
  ASSIGNED: { bg: Clucky.infoSoft, fg: Clucky.info, label: 'Đã nhận đơn' },
  ARRIVED_STORE: { bg: Clucky.infoSoft, fg: Clucky.info, label: 'Đã tới quán' },
  PICKED_UP: { bg: Clucky.goldSoft, fg: Clucky.espresso, label: 'Đã lấy món' },
  SHIPPING: { bg: Clucky.goldSoft, fg: Clucky.espresso, label: 'Đang giao' },
  DELIVERED: { bg: Clucky.successSoft, fg: Clucky.success, label: 'Đã giao' },
  FAILED: { bg: Clucky.dangerSoft, fg: Clucky.danger, label: 'Thất bại' },
  CANCELLED: { bg: '#ECE8E1', fg: Clucky.muted, label: 'Đã hủy' },
  COLLECTED_BY_RIDER: { bg: Clucky.warningSoft, fg: Clucky.warning, label: 'Chờ nộp quán' },
  REMITTED_TO_STORE: { bg: Clucky.successSoft, fg: Clucky.success, label: 'Đã đối soát' },
  DISCREPANCY: { bg: Clucky.dangerSoft, fg: Clucky.danger, label: 'Chênh lệch' },
};

export function StatusPill({ value }: { value: string }) {
  const tone = PALETTE[value] ?? { bg: Clucky.cream, fg: Clucky.espresso, label: value };
  return (
    <View style={[styles.pill, { backgroundColor: tone.bg }]}>
      <Text style={[styles.text, { color: tone.fg }]}>{tone.label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  pill: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    alignSelf: 'flex-start',
  },
  text: {
    fontSize: 12,
    fontWeight: '700',
  },
});
