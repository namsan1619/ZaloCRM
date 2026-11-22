// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
// Unit test hợp đồng SSO-lite ZaloCRM ↔ NghiaCRM (hàm thuần crypto, không DB).
// Token = base64url(payload) + "." + exp + "." + base64url(hmacSHA256(secret, body.exp)).
import { afterEach, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  SSO_TOKEN_TTL_SECONDS,
  CrmSsoSecretMissingError,
  CrmSsoTokenInvalidError,
  mintSsoToken,
  verifySsoToken,
} from './crm-link-service.js';

const SECRET = 'ab'.repeat(32); // hex 64 ký tự như hợp đồng

function hmacSig(secret: string, data: string): string {
  return createHmac('sha256', secret).update(data).digest('base64url');
}

describe('crm-link-service — hợp đồng SSO-lite', () => {
  afterEach(() => {
    delete process.env.CRM_SSO_SECRET;
  });

  it('mint + verify roundtrip giữ nguyên payload (email chuẩn hoá lowercase)', () => {
    process.env.CRM_SSO_SECRET = SECRET;
    const token = mintSsoToken({ email: 'Admin@NghiaLand.com', phone: '84936866826', uid: 'zalo-uid-1' });
    const payload = verifySsoToken(token);
    expect(payload).toEqual({ email: 'admin@nghialand.com', phone: '84936866826', uid: 'zalo-uid-1', next: null, name: null });
  });

  it('mint + verify bảo toàn name (không bị mất khi verify)', () => {
    process.env.CRM_SSO_SECRET = SECRET;
    const token = mintSsoToken({ email: 'a@b.com', uid: 'zalo-uid-2', name: 'Nguyễn Văn A (Zalo)' });
    const payload = verifySsoToken(token);
    expect(payload.name).toBe('Nguyễn Văn A (Zalo)');
    expect(payload.uid).toBe('zalo-uid-2');
    const body = Buffer.from(token.split('.')[0], 'base64url').toString('utf8');
    expect(JSON.parse(body)).toEqual({
      email: 'a@b.com', phone: null, uid: 'zalo-uid-2', next: null, name: 'Nguyễn Văn A (Zalo)',
    });
  });

  it('token cũ không có name → verify trả name=null (backward compatible)', () => {
    process.env.CRM_SSO_SECRET = SECRET;
    const body = Buffer.from(JSON.stringify({ email: 'old@b.com', phone: null, uid: 'u1', next: null })).toString('base64url');
    const exp = String(Math.floor(Date.now() / 1000) + 60);
    const token = `${body}.${exp}.${hmacSig(SECRET, `${body}.${exp}`)}`;
    expect(verifySsoToken(token)).toEqual({ email: 'old@b.com', phone: null, uid: 'u1', next: null, name: null });
  });

  it('token đúng format body.exp.sig — base64url không padding, exp ~ now + TTL', () => {
    process.env.CRM_SSO_SECRET = SECRET;
    const token = mintSsoToken({ email: 'a@b.com' });
    const parts = token.split('.');
    expect(parts).toHaveLength(3);
    expect(parts[0]).not.toMatch(/[+/]/);
    expect(parts[2]).not.toMatch(/[+/]/);
    expect(parts[2]).toBe(hmacSig(SECRET, `${parts[0]}.${parts[1]}`));
    const nowSec = Math.floor(Date.now() / 1000);
    expect(Number(parts[1])).toBeGreaterThan(nowSec);
    expect(Number(parts[1])).toBeLessThanOrEqual(nowSec + SSO_TOKEN_TTL_SECONDS);
  });

  it('nội dung payload đọc được đúng JSON từ phần body', () => {
    process.env.CRM_SSO_SECRET = SECRET;
    const token = mintSsoToken({ email: 'a@b.com', phone: null, uid: null, next: '/crm/sso' });
    const body = Buffer.from(token.split('.')[0], 'base64url').toString('utf8');
    expect(JSON.parse(body)).toEqual({ email: 'a@b.com', phone: null, uid: null, next: '/crm/sso', name: null });
  });

  it('thay đổi payload nhưng giữ sig → HMAC không khớp', () => {
    process.env.CRM_SSO_SECRET = SECRET;
    const token = mintSsoToken({ email: 'a@b.com' });
    const [, exp, sig] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ email: 'attacker@evil.com' })).toString('base64url');
    expect(() => verifySsoToken(`${forged}.${exp}.${sig}`)).toThrow(CrmSsoTokenInvalidError);
  });

  it('sig sai hoàn toàn → invalid', () => {
    process.env.CRM_SSO_SECRET = SECRET;
    const token = mintSsoToken({ email: 'a@b.com' });
    const [body, exp] = token.split('.');
    expect(() => verifySsoToken(`${body}.${exp}.${hmacSig('khac-secret-32-ky-tu-laaazzz!!', `${body}.${exp}`)}`))
      .toThrow(CrmSsoTokenInvalidError);
  });

  it('token quá hạn (exp trong quá khứ) → invalid', () => {
    process.env.CRM_SSO_SECRET = SECRET;
    const token = mintSsoToken({ email: 'a@b.com' });
    const [body] = token.split('.');
    const exp = String(Math.floor(Date.now() / 1000) - 1);
    expect(() => verifySsoToken(`${body}.${exp}.${hmacSig(SECRET, `${body}.${exp}`)}`))
      .toThrow(CrmSsoTokenInvalidError);
  });

  it('token sai định dạng (số phần != 3) → invalid', () => {
    process.env.CRM_SSO_SECRET = SECRET;
    expect(() => verifySsoToken('chay-ba-phan-no')).toThrow(CrmSsoTokenInvalidError);
    expect(() => verifySsoToken('')).toThrow(CrmSsoTokenInvalidError);
  });

  it('payload thiếu email → invalid', () => {
    process.env.CRM_SSO_SECRET = SECRET;
    const body = Buffer.from(JSON.stringify({ phone: '849' })).toString('base64url');
    const exp = String(Math.floor(Date.now() / 1000) + 60);
    expect(() => verifySsoToken(`${body}.${exp}.${hmacSig(SECRET, `${body}.${exp}`)}`))
      .toThrow(CrmSsoTokenInvalidError);
  });

  it('thiếu CRM_SSO_SECRET → CrmSsoSecretMissingError cả mint lẫn verify', () => {
    expect(() => mintSsoToken({ email: 'a@b.com' })).toThrow(CrmSsoSecretMissingError);
    expect(() => verifySsoToken('a.1.b')).toThrow(CrmSsoSecretMissingError);
  });

  it('secret quá ngắn (< 32 ký tự) → CrmSsoSecretMissingError', () => {
    process.env.CRM_SSO_SECRET = 'quang-yeu';
    expect(() => mintSsoToken({ email: 'a@b.com' })).toThrow(CrmSsoSecretMissingError);
  });
});