// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * use-outreach-campaign.ts — API cho "Chiến dịch từ tệp" (bản Community).
 *
 * 2 nút trong /marketing/lists ("Tạo campain từ tệp này" / "Tạo Mục tiêu từ tệp này")
 * trước đây trỏ vào engine Mục tiêu của bản Extension → bản Community bấm không có
 * phản ứng. Composable này gọi bộ API core để tạo + theo dõi chiến dịch thật.
 */
import { ref } from 'vue';
import { api } from '@/api/index';

export type CampaignKind = 'friend_request' | 'message';
export type CampaignStatus = 'running' | 'paused' | 'done' | 'cancelled';

export interface CampaignPreview {
  kind: CampaignKind;
  kindLabel: string;
  eligible: number;
  totalInList: number;
  needLookup: number;
  estimatedMinutes: number;
}

export interface CampaignCounts {
  pending: number;
  sent: number;
  failed: number;
  skipped: number;
}

export interface CampaignTargetRow {
  id: string;
  name: string | null;
  phone: string | null;
  status: 'sent' | 'failed' | 'skipped';
  errorCode: string | null;
  errorDetail: string | null;
  processedAt: string | null;
}

export interface CampaignDetail {
  campaign: {
    id: string;
    name: string;
    kind: CampaignKind;
    kindLabel: string;
    status: CampaignStatus;
    message: string;
    delaySeconds: number;
    totalTargets: number;
    createdAt: string;
    finishedAt: string | null;
    lastError: string | null;
  };
  counts: CampaignCounts;
  recentTargets: CampaignTargetRow[];
}

export interface CreateCampaignPayload {
  kind: CampaignKind;
  zaloAccountId: string;
  message: string;
  delaySeconds: number;
  maxTargets?: number;
}

export function useOutreachCampaign() {
  const loading = ref(false);

  async function fetchPreview(
    listId: string,
    params: { kind: CampaignKind; zaloAccountId: string; delaySeconds: number },
  ): Promise<CampaignPreview | null> {
    if (!listId || !params.zaloAccountId) return null;
    try {
      const res = await api.get(`/customer-lists/${listId}/campaign-preview`, {
        params: {
          kind: params.kind,
          zaloAccountId: params.zaloAccountId,
          delaySeconds: params.delaySeconds,
        },
      });
      return res.data as CampaignPreview;
    } catch (err) {
      console.error('[outreach-campaign] preview failed:', err);
      return null;
    }
  }

  async function createCampaign(
    listId: string,
    payload: CreateCampaignPayload,
  ): Promise<{ id: string; totalTargets: number } | null> {
    loading.value = true;
    try {
      const res = await api.post(`/customer-lists/${listId}/campaigns`, payload);
      return res.data as { id: string; totalTargets: number };
    } catch (err: unknown) {
      const detail = (err as { response?: { data?: { detail?: string } } })?.response?.data?.detail;
      console.error('[outreach-campaign] create failed:', err, detail);
      throw new Error(detail || 'create_failed');
    } finally {
      loading.value = false;
    }
  }

  async function fetchCampaign(campaignId: string): Promise<CampaignDetail | null> {
    try {
      const res = await api.get(`/outreach-campaigns/${campaignId}`);
      return res.data as CampaignDetail;
    } catch (err) {
      console.error('[outreach-campaign] fetch detail failed:', err);
      return null;
    }
  }

  async function controlCampaign(
    campaignId: string,
    action: 'pause' | 'resume' | 'cancel',
  ): Promise<{ ok: boolean; status?: string } | null> {
    try {
      const res = await api.post(`/outreach-campaigns/${campaignId}/${action}`);
      return res.data as { ok: boolean; status?: string };
    } catch (err) {
      console.error(`[outreach-campaign] ${action} failed:`, err);
      return null;
    }
  }

  return { loading, fetchPreview, createCampaign, fetchCampaign, controlCampaign };
}
