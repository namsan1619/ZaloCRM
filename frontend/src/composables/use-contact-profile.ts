// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * use-contact-profile.ts — Composable cho tab "Hồ sơ KH tổng hợp".
 *
 * Backend endpoint: GET /api/v1/contacts/:id/profile (đã implement —
 * backend/src/modules/contacts/profile-routes.ts).
 *
 * Ghi chú:
 *   - Token tự gắn qua request interceptor của api client.
 *   - Cache 60s/contact để tránh refetch quá nhiều khi switch qua lại.
 */
import { ref } from 'vue';
import { api } from '@/api/index';

// ─── Types: API contract (cần backend implement) ────────────────────────

export interface ContactProfileResponse {
  contact: {
    id: string;
    displayName: string;
    fullName: string | null;
    crmName: string | null;
    /** 3 field này ẨN khỏi ChatContactPanel cột 4, chỉ hiển thị ở đây */
    email: string | null;
    addressLine: string | null;
    occupation: string | null;
    /** Multi-phone */
    phone: string | null;
    phone2: string | null;
    phone3: string | null;
    /** Profile demographics */
    gender: string | null;
    birthDate: string | null;
    birthYear: number | null;
    province: string | null;
    district: string | null;
    ward: string | null;
    /** Aggregated từ Friend rows */
    leadScore: number;
    statusId: string | null;
    statusName: string | null;
    avatarUrl: string | null;
  };
  /** Tất cả Friend rows (per-pair) của KH này */
  friends: Array<{
    id: string;
    zaloUid: string | null;
    accountId: string;
    accountName: string | null;
    displayName: string | null;
    aliasInNick: string | null;
    leadScore: number;
    statusName: string | null;
    relationshipKind: string;
    totalInbound: number;
    totalOutbound: number;
    lastInboundAt: string | null;
  }>;
  /** Score MAX across friends (Phase 6 architecture) */
  aggregateScore: number;
  /** Tags gộp từ Contact.tags + UNION(Friend.crmTagsPerNick) — dedupe */
  aggregateTags: string[];
  /** Sale có Friend leadScore cao nhất + lastInboundAt < 14d */
  primaryOwner: {
    userId: string;
    userName: string;
  } | null;
  /** ActivityLog của contact (entityType='contact'), mới nhất trước */
  timeline: Array<{
    id: string;
    action: string;
    category: string | null;
    createdAt: string;
    actorName: string | null;
  }>;
}

// ─── Composable ─────────────────────────────────────────────────────────

export function useContactProfile() {
  const profile = ref<ContactProfileResponse | null>(null);
  const loading = ref(false);
  const error = ref<string | null>(null);

  const cache = new Map<string, { data: ContactProfileResponse; at: number }>();
  const CACHE_TTL_MS = 60_000;

  async function fetchContactProfile(contactId: string): Promise<ContactProfileResponse | null> {
    const cached = cache.get(contactId);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      profile.value = cached.data;
      return cached.data;
    }

    loading.value = true;
    error.value = null;
    try {
      const { data } = await api.get(`/contacts/${contactId}/profile`);
      profile.value = data;
      cache.set(contactId, { data, at: Date.now() });
      return data;
    } catch (err: any) {
      error.value = err?.response?.data?.error || err?.message || 'failed';
      return null;
    } finally {
      loading.value = false;
    }
  }

  function clear() {
    profile.value = null;
    error.value = null;
    cache.clear();
  }

  return { profile, loading, error, fetchContactProfile, clear };
}
