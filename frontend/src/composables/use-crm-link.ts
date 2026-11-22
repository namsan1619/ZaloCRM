// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * use-crm-link.ts — Composable mở contact hiện tại sang NghiaCRM (SSO-lite).
 *
 * Backend endpoint: GET /api/v1/crm/link?contactId=[&intent=match] (có JWT user) → { crmUrl }.
 * Token SSO do backend ký (CRM_SSO_SECRET chỉ ở server) — frontend KHÔNG bao giờ
 * thấy secret, chỉ nhận URL đã gắn token rồi mở tab mới.
 *
 *  - openInCrm(contactId)      — mở hồ sơ KH trong NghiaCRM (mặc định, intent absent).
 *  - openMatchInCrm(contactId) — deep link "Tư vấn KB": intent=match → NghiaCRM mở thẳng
 *                                tab match trong danh sách KH, lọc theo SĐT của contact.
 *
 * Lưu ý: nếu access token hết hạn, api interceptor tự refresh/redirect /login
 * (xem @/api/index) — composable không cần tự xử lý trường hợp này.
 */
import { ref, type Ref } from 'vue';
import { api } from '@/api/index';

interface CrmLinkResponse {
  crmUrl: string;
}

export function useCrmLink() {
  const loading = ref(false);      // openInCrm
  const matchLoading = ref(false); // openMatchInCrm
  const error = ref<string | null>(null);

  /** Mở URL CRM đã mint (tab mới). Trả URL để caller có thể log/toast nếu cần. */
  async function openCrmUrl(params: Record<string, string>, busy: Ref<boolean>): Promise<string | null> {
    if (busy.value) return null;
    busy.value = true;
    error.value = null;
    try {
      const { data } = await api.get<CrmLinkResponse>('/crm/link', { params });
      if (!data?.crmUrl) throw new Error('Thiếu crmUrl trong response');
      window.open(data.crmUrl, '_blank', 'noopener');
      return data.crmUrl;
    } catch (err: any) {
      error.value = err?.response?.data?.error || err?.message || 'Không mở được CRM';
      return null;
    } finally {
      busy.value = false;
    }
  }

  /** Mở contact trong CRM (tab mới). */
  async function openInCrm(contactId: string): Promise<string | null> {
    if (!contactId) return null;
    return openCrmUrl({ contactId }, loading);
  }

  /** Mở "tư vấn KB" — deep link vào tab match của NghiaCRM lọc theo SĐT contact. */
  async function openMatchInCrm(contactId: string): Promise<string | null> {
    if (!contactId) return null;
    return openCrmUrl({ contactId, intent: 'match' }, matchLoading);
  }

  return { loading, matchLoading, error, openInCrm, openMatchInCrm };
}