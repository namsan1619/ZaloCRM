// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * crm-link-service.ts — Cầu nối SSO-lite ZaloCRM ↔ NghiaCRM (Phase 3).
 *
 * Hợp đồng token (2 repo GIỐNG HỆT):
 *   token = base64url(payloadJson) + "." + exp(epoch giây) + "." +
 *           base64url(hmacSHA256(secret, base64url(payloadJson) + "." + exp))
 *
 *   - base64url KHÔNG padding (+ → -, / → _). Node tự sinh đúng:
 *     Buffer.toString('base64url') / createHmac().digest('base64url').
 *   - payload JSON = { email: string, phone?: string|null, uid?: string|null, next?: string|null, name?: string|null }
 *   - exp = now + 300 giây. Verify BẮT BUỘC check exp (quá hạn → 401/redirect login).
 *   - So sánh HMAC timing-safe (timingSafeEqual).
 *
 * Secret đọc từ process.env.CRM_SSO_SECRET (hex 64 ký tự, CHỈ trên server — KHÔNG bao giờ
 * xuống browser). Thiếu/ngắn secret → mint/verify throw CrmSsoSecretMissingError để route
 * trả 503 với message rõ ràng thay vì sinh token không ký được.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export interface SsoTokenPayload {
  email: string;
  phone?: string | null;
  uid?: string | null;
  next?: string | null;
  name?: string | null;
}

/** Tuổi thọ SSO token (giây) — đủ cho redirect login chéo, không cần dài hơn. */
export const SSO_TOKEN_TTL_SECONDS = 300;

const CRM_SSO_SECRET_ENV = 'CRM_SSO_SECRET';
/** Ngưỡng an toàn tối thiểu — hợp đồng yêu cầu hex 64 ký tự (openssl rand -hex 32). */
const MIN_SECRET_LENGTH = 32;

export class CrmSsoSecretMissingError extends Error {
  statusCode = 503 as const;
  code = 'crm_sso_not_configured' as const;
  constructor() {
    super(
      'Cầu nối CRM chưa cấu hình CRM_SSO_SECRET (xem backend/.env.example) — liên hệ quản trị viên.',
    );
    this.name = 'CrmSsoSecretMissingError';
  }
}

export class CrmSsoTokenInvalidError extends Error {
  statusCode = 401 as const;
  code = 'crm_sso_invalid' as const;
  constructor(message = 'Token cầu nối CRM không hợp lệ') {
    super(message);
    this.name = 'CrmSsoTokenInvalidError';
  }
}

/** Đọc secret — throw rõ ràng nếu thiếu/ngắn thay vì mint token vô nghĩa. */
export function getCrmSsoSecret(): string {
  const secret = process.env[CRM_SSO_SECRET_ENV]?.trim();
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    throw new CrmSsoSecretMissingError();
  }
  return secret;
}

function toBase64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function fromBase64UrlJson<T>(raw: string): T {
  return JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as T;
}

/**
 * Mint SSO token theo hợp đồng SSO-lite.
 * Throw CrmSsoSecretMissingError nếu chưa cấu hình secret.
 */
export function mintSsoToken(payload: SsoTokenPayload): string {
  const secret = getCrmSsoSecret();
  const exp = Math.floor(Date.now() / 1000) + SSO_TOKEN_TTL_SECONDS;
  const body = toBase64UrlJson({
    email: payload.email,
    phone: payload.phone ?? null,
    uid: payload.uid ?? null,
    next: payload.next ?? null,
    name: payload.name ?? null,
  });
  const data = `${body}.${exp}`;
  const sig = createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

/**
 * Verify token: check exp + so sánh HMAC timing-safe.
 * Trả payload chuẩn hoá (email lowercase). Throw CrmSsoTokenInvalidError (401) hoặc
 * CrmSsoSecretMissingError (503) nếu chưa cấu hình secret.
 */
export function verifySsoToken(token: string): SsoTokenPayload {
  if (typeof token !== 'string' || !token) {
    throw new CrmSsoTokenInvalidError('Thiếu token cầu nối CRM');
  }
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new CrmSsoTokenInvalidError('Token cầu nối CRM sai định dạng');
  }
  const secret = getCrmSsoSecret();
  const [body, expRaw, sigRaw] = parts;

  // Recompute HMAC — so sánh timing-safe. Độ dài lệch → trả sớm (vô hại, không lộ thông tin).
  const expected = createHmac('sha256', secret).update(`${body}.${expRaw}`).digest();
  const actual = Buffer.from(sigRaw, 'base64url');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw new CrmSsoTokenInvalidError('Chữ ký token cầu nối CRM không khớp');
  }

  // BẮT BUỘC check exp — token quá hạn coi như invalid (401 → redirect login).
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000)) {
    throw new CrmSsoTokenInvalidError('Token cầu nối CRM đã hết hạn');
  }

  const payload = fromBase64UrlJson<SsoTokenPayload>(body);
  if (!payload || typeof payload.email !== 'string' || !payload.email.trim()) {
    throw new CrmSsoTokenInvalidError('Token cầu nối CRM thiếu email');
  }
  return {
    email: payload.email.trim().toLowerCase(),
    phone: payload.phone ?? null,
    uid: payload.uid ?? null,
    next: payload.next ?? null,
    name: payload.name ?? null,
  };
}