import React, { useCallback, useEffect, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { StatusPill } from '../components/StatusPill';
import { driverShippingApi } from '../lib/api';
import type { CodSummary } from '../lib/types';
import { Clucky, formatShortTime, formatVnd } from '../theme/clucky';

export function CodScreen() {
  const [summary, setSummary] = useState<CodSummary | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    try {
      setSummary(await driverShippingApi.codSettlements());
    } catch {
      // Keep prior state.
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <Text style={styles.title}>Đối soát tiền mặt COD</Text>
        <Text style={styles.sub}>Tiền COD khách trả sẽ được nộp về chi nhánh cuối ca</Text>
        <View style={styles.kpiRow}>
          <View style={styles.kpiCard}>
            <Text style={styles.kpiLabel}>Đang giữ ({summary?.pendingCount ?? 0} đơn)</Text>
            <Text style={styles.kpiPending}>{formatVnd(summary?.totalPendingAmount)}</Text>
          </View>
          <View style={styles.kpiCard}>
            <Text style={styles.kpiLabel}>Đã nộp chi nhánh</Text>
            <Text style={styles.kpiDone}>{formatVnd(summary?.totalRemittedAmount)}</Text>
          </View>
        </View>
      </View>

      <ScrollView
        contentContainerStyle={styles.list}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={async () => {
              setRefreshing(true);
              await load();
              setRefreshing(false);
            }}
          />
        }
      >
        {(summary?.items ?? []).length === 0 ? (
          <Text style={styles.empty}>Chưa có khoản COD nào được ghi nhận.</Text>
        ) : (
          summary!.items.map((item) => (
            <View key={item.id} style={styles.card}>
              <View style={styles.row}>
                <Text style={styles.orderTitle}>Đơn #{item.orderId}</Text>
                <StatusPill value={item.status} />
              </View>
              <Text style={styles.line}>Đã thu khách: {formatVnd(item.collectedAmount)} · {formatShortTime(item.collectedAt)}</Text>
              {item.remittedAmount != null && (
                <Text style={styles.line}>
                  Đã nộp quán: {formatVnd(item.remittedAmount)}
                  {item.varianceAmount ? ` (lệch ${formatVnd(item.varianceAmount)})` : ''}
                </Text>
              )}
              {item.note ? <Text style={styles.note}>Ghi chú: {item.note}</Text> : null}
            </View>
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
    paddingTop: 16,
    paddingBottom: 18,
    borderBottomLeftRadius: 24,
    borderBottomRightRadius: 24,
  },
  title: { fontSize: 20, fontWeight: '800', color: Clucky.creamLight },
  sub: { fontSize: 12, color: Clucky.gold, marginTop: 4 },
  kpiRow: { flexDirection: 'row', gap: 10, marginTop: 14 },
  kpiCard: { flex: 1, backgroundColor: Clucky.creamLight, borderRadius: 14, padding: 12 },
  kpiLabel: { fontSize: 11, color: Clucky.muted, fontWeight: '700' },
  kpiPending: { fontSize: 18, fontWeight: '800', color: Clucky.wineRed, marginTop: 4 },
  kpiDone: { fontSize: 18, fontWeight: '800', color: Clucky.success, marginTop: 4 },
  list: { padding: 14, paddingBottom: 28 },
  empty: { textAlign: 'center', color: Clucky.muted, marginTop: 48, fontSize: 14 },
  card: {
    backgroundColor: Clucky.white,
    borderRadius: 16,
    padding: 14,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: Clucky.border,
  },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 },
  orderTitle: { fontSize: 15, fontWeight: '800', color: Clucky.espresso },
  line: { fontSize: 13, color: Clucky.espresso, marginTop: 2 },
  note: { fontSize: 12, color: Clucky.muted, marginTop: 4, fontStyle: 'italic' },
});
