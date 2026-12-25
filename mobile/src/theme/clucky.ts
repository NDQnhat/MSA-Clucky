/** Official Clucky palette from architechture/docs/Brand_Guidelines.md */
export const Clucky = {
  espresso: '#16100D',
  cream: '#F5EDE0',
  creamLight: '#FFF9F0',
  wineRed: '#8F1216',
  wineRedDark: '#6E0D10',
  gold: '#C9A227',
  goldSoft: '#F3E5B5',
  success: '#1E7A46',
  successSoft: '#E3F3EA',
  warning: '#D97706',
  warningSoft: '#FEF3C7',
  danger: '#B42318',
  dangerSoft: '#FEE4E2',
  info: '#22577A',
  infoSoft: '#E0F0F8',
  muted: '#6B6259',
  border: '#E8E2D9',
  white: '#FFFFFF',
} as const;

export const FAILURE_REASONS = [
  { code: 'CUSTOMER_UNREACHABLE', label: 'Không liên lạc được với khách' },
  { code: 'CUSTOMER_ABSENT', label: 'Khách không có mặt tại địa chỉ' },
  { code: 'WRONG_ADDRESS', label: 'Sai hoặc thiếu địa chỉ giao hàng' },
  { code: 'ACCESS_BLOCKED', label: 'Không vào được tòa nhà / khu vực' },
  { code: 'CUSTOMER_REFUSED', label: 'Khách từ chối nhận hàng' },
  { code: 'DAMAGED_ITEMS', label: 'Món bị đổ/vỡ, không đủ điều kiện giao' },
  { code: 'RIDER_INCIDENT', label: 'Sự cố phương tiện / tài xế' },
  { code: 'OTHER', label: 'Lý do khác (bắt buộc ghi chú)' },
] as const;

export function formatVnd(amount?: number | null): string {
  const value = Number(amount ?? 0);
  if (!Number.isFinite(value)) return '0đ';
  return `${Math.round(value).toLocaleString('vi-VN')}đ`;
}

export function formatShortTime(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
}
