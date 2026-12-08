// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * use-crm-sync.ts — Kéo khách hàng mới / vừa sửa từ NghiaCRM về ZaloCRM.
 *
 * Marketing sheet dòng 36: cần phần đồng bộ KH từ https://crm.nghialand.com/customers
 * sang https://zlcrm.nghialand.com/contacts, đồng thời cập nhật trạng thái hai bên cho
 * đồng nhất. Composable này bọc một lệnh `POST /crm/sync-customers`: server đọc danh sách
 * KH ở NghiaCRM, tự khớp theo SĐT chuẩn hoá rồi tạo mới / cập nhật contact tương ứng.
 * Frontend chỉ gọi lệnh và hiển thị số liệu tổng kết — không tự đối chiếu SĐT.
 */
import { ref } from 'vue';
import { api } from '@/api/index';

export interface CrmSyncResult {
  created: number;
  updated: number;
  skipped: number;
  errors: number;
  total: number;
}

/** Mã lỗi backend → thông báo tiếng Việt cho người dùng. */
const ERROR_MESSAGES: Record<string, string> = {
  crm_sync_disabled: 'Đồng bộ CRM đang tắt (CRM_SYNC_ENABLED=false)',
  crm_sso_not_configured: 'Chưa cấu hình CRM_SSO_SECRET trên máy chủ',
  CRM_UNREACHABLE: 'Không kết nối được tới máy chủ CRM',
  CRM_FETCH_FAILED: 'Máy chủ CRM trả lỗi',
};

export function useCrmSync() {
  const syncing = ref(false);
  const error = ref<string | null>(null);
  const lastResult = ref<CrmSyncResult | null>(null);

  /**
   * Chạy 1 lần đồng bộ CRM. Trả true khi backend báo thành công (kèm số liệu ở
   * lastResult), false khi lỗi (kèm thông báo tiếng Việt ở error).
   */
  async function syncFromCrm(): Promise<boolean> {
    syncing.value = true;
    error.value = null;
    try {
      const res = await api.post<{ result: CrmSyncResult }>('/crm/sync-customers');
      lastResult.value = res.data.result;
      return true;
    } catch (err: unknown) {
      const e = err as { response?: { data?: { error?: string } } };
      const code = e.response?.data?.error;
      error.value = (code && ERROR_MESSAGES[code]) || 'Đồng bộ thất bại';
      return false;
    } finally {
      syncing.value = false;
    }
  }

  return { syncing, error, lastResult, syncFromCrm };
}
