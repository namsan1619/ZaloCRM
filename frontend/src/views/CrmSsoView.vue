<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<!-- Copyright (C) 2026 Nguyễn Tiến Lộc -->
<!--
  CrmSsoView — trang CÔNG KHAI nhận deep-link SSO-lite từ NghiaCRM (2026-11-19).
  NghiaCRM mint token (HMAC + exp 300s) → GET /api/v1/crm/sso?token= (public) →
  backend verify + tìm user theo payload.email → trả { token, refreshToken, user }
  GIỐNG response /auth/login. Frontend persist qua useAuthStore.persistTokens,
  rồi resolve hội thoại theo phone payload → /chat/<convId> hoặc /contacts?search=.
-->
<template>
  <div class="crm-sso-page">
    <p>Đang đăng nhập…</p>
  </div>
</template>

<script setup lang="ts">
import axios from 'axios';
import { onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api } from '@/api';
import { useAuthStore } from '@/stores/auth';

const route = useRoute();
const router = useRouter();
const authStore = useAuthStore();

function redirectToLogin() {
  router.replace({ path: '/login', query: { reason: 'sso' } });
}

async function completeSso() {
  const rawToken = route.query.token;
  const token = typeof rawToken === 'string' ? rawToken : '';
  if (!token) {
    redirectToLogin();
    return;
  }

  let response;
  try {
    // Dùng axios TRẦN (không qua interceptor): endpoint SSO public nên KHÔNG được
    // gắn token cũ / chạy response interceptor — interceptor 401 có thể redirect
    // /login giữa chừng khi login thay thế chưa hoàn tất.
    response = await axios.get('/api/v1/crm/sso', { params: { token } });
  } catch {
    redirectToLogin();
    return;
  }

  const accessToken = response.data?.token;
  const refreshToken = response.data?.refreshToken;
  if (typeof accessToken !== 'string' || !accessToken) {
    redirectToLogin();
    return;
  }

  // persistTokens() là hàm private trong auth store (chưa expose ở return) — replicate
  // đúng hành vi (Phase 2 token hardening): set reactive ref + localStorage. Làm BẰNG
  // TAY ở đây để tránh sửa file ngoài ownership (KHÔNG đụng stores/auth.ts).
  authStore.token = accessToken; // Pinia setup-store unwrap ref → token.value
  localStorage.setItem('token', accessToken);
  if (typeof refreshToken === 'string' && refreshToken) {
    localStorage.setItem('refreshToken', refreshToken);
  }

  try {
    // User shape chuẩn hoá giống /auth/login (grants/isFullAccess/deptRole/...).
    // fetchProfile đọc token mới từ localStorage → đúng session SSO vừa tạo.
    await authStore.fetchProfile();
  } catch {
    redirectToLogin();
    return;
  }

  // Phone KHÁCH HÀNG từ payload SSO (NghiaCRM mint { email, phone: customer.zaloPhone }).
  // Backend expose ở field top-level `phone` (mở rộng shape login); giữ `user.phone`
  // làm fallback nếu response trả nguyên shape { token, refreshToken, user }.
  const phone = String(
    response.data?.phone ?? response.data?.ssoPhone ?? response.data?.user?.phone ?? '',
  ).trim();

  if (!phone) {
    router.replace('/');
    return;
  }

  try {
    const resolved = await api.get('/crm/resolve-chat', { params: { phone } });
    const conversationId = resolved.data?.conversationId;
    if (typeof conversationId === 'string' && conversationId) {
      router.replace(`/chat/${encodeURIComponent(conversationId)}`);
    } else {
      router.replace({ path: '/contacts', query: { search: phone } });
    }
  } catch {
    // Đăng nhập SSO đã thành công; không resolve được chat thì vẫn vào search
    // contacts theo phone (không mất session).
    router.replace({ path: '/contacts', query: { search: phone } });
  }
}

onMounted(() => {
  void completeSso();
});
</script>

<style scoped>
.crm-sso-page {
  min-height: 100vh;
  display: grid;
  place-items: center;
  color: #0e445a;
  font-size: 15px;
}
</style>