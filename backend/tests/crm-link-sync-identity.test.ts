import { describe, expect, it } from 'vitest';
import {
  buildContactIdentityUpdate,
  isCrmSsoSecretValid,
  parsePageQuery,
  parseSyncIdentityBody,
  resolveContactDisplayName,
} from '../src/modules/crm-link/sync-identity-routes.js';

describe('crm identity sync helpers', () => {
  it('compares the shared secret without accepting missing or wrong values', () => {
    expect(isCrmSsoSecretValid('shared-secret', 'shared-secret')).toBe(true);
    expect(isCrmSsoSecretValid('wrong-secret', 'shared-secret')).toBe(false);
    expect(isCrmSsoSecretValid(undefined, 'shared-secret')).toBe(false);
    expect(isCrmSsoSecretValid('', 'shared-secret')).toBe(false);
  });

  it('normalizes identity payload and preserves optional fields', () => {
    expect(parseSyncIdentityBody({ zaloUid: '  uid-1 ', phone: '093 666 8266', name: '  Lan  ' })).toEqual({
      ok: true,
      zaloUid: 'uid-1',
      phone: '093 666 8266',
      canonPhone: '84936668266',
      name: 'Lan',
    });
    expect(parseSyncIdentityBody({ zaloUid: 'uid-only' })).toEqual({
      ok: true,
      zaloUid: 'uid-only',
      phone: null,
      canonPhone: null,
      name: null,
    });
  });

  it('rejects payloads without a usable identity key', () => {
    expect(parseSyncIdentityBody(null)).toEqual({ ok: false, error: 'invalid_body' });
    expect(parseSyncIdentityBody({ name: 'Lan' })).toEqual({ ok: false, error: 'no_match_key' });
    expect(parseSyncIdentityBody({ phone: 'not-a-phone' })).toEqual({ ok: false, error: 'no_match_key' });
  });

  it('ignores an invalid optional phone when zaloUid is usable', () => {
    expect(parseSyncIdentityBody({ zaloUid: 'uid-1', phone: 'not-a-phone', name: 'Lan' })).toEqual({
      ok: true,
      zaloUid: 'uid-1',
      phone: null,
      canonPhone: null,
      name: 'Lan',
    });
  });

  it('builds only non-empty contact updates', () => {
    expect(buildContactIdentityUpdate({ phone: '0936668266', canonPhone: '84936668266', name: 'Lan' })).toEqual({
      phone: '0936668266',
      phoneNormalized: '84936668266',
      crmName: 'Lan',
    });
    expect(buildContactIdentityUpdate({ phone: null, canonPhone: null, name: null })).toBeNull();
    expect(buildContactIdentityUpdate({ phone: null, canonPhone: null, name: 'Lan' })).toEqual({ crmName: 'Lan' });
  });

  it('resolves CRM name before Zalo name and username', () => {
    expect(resolveContactDisplayName({ crmName: 'CRM Lan', fullName: 'Zalo Lan', zaloUsername: 'lan.zalo' })).toBe('CRM Lan');
    expect(resolveContactDisplayName({ crmName: null, fullName: 'Zalo Lan', zaloUsername: 'lan.zalo' })).toBe('Zalo Lan');
    expect(resolveContactDisplayName({ crmName: null, fullName: null, zaloUsername: 'lan.zalo' })).toBe('lan.zalo');
    expect(resolveContactDisplayName({ crmName: '  ', fullName: '  ', zaloUsername: '  ' })).toBeNull();
  });

  it('parses and clamps batch pagination', () => {
    expect(parsePageQuery({})).toEqual({ limit: 100, offset: 0 });
    expect(parsePageQuery({ limit: '20', offset: '40' })).toEqual({ limit: 20, offset: 40 });
    expect(parsePageQuery({ limit: '9999', offset: '-4' })).toEqual({ limit: 500, offset: 0 });
    expect(parsePageQuery({ limit: 'invalid', offset: 'invalid' })).toEqual({ limit: 100, offset: 0 });
  });
});
