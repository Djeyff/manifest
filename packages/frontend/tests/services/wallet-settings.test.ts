import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * The wallet settings client talks to the REAL backend contract. These
 * receipts pin the paths it calls — in particular the provider-key list,
 * which must NOT live under /wallets/: the wallets controller owns a `:id`
 * route there and shadows every sibling path (404 "Wallet not found").
 */

const keys = [
  { id: 'tp-1', label: 'RCR', provider: 'zai', room: 'RCR', bound_wallet_id: 'w-main' },
];

let calls: string[] = [];

beforeEach(() => {
  calls = [];
  vi.stubGlobal('fetch', async (url: string) => {
    calls.push(String(url));
    const payload = String(url).endsWith('/wallet-console/keys')
      ? { keys }
      : { wallets: [], settings: {}, state: {}, audit: [] };
    return {
      ok: true,
      json: async () => payload,
      text: async () => JSON.stringify(payload),
    } as unknown as Response;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('wallet settings client paths', () => {
  it('reads the provider keys from /wallet-console/keys', async () => {
    const { fetchProviderKeys } = await import('../../src/services/api/wallet-settings.js');
    const list = await fetchProviderKeys();
    expect(calls[0]).toContain('/api/v1/wallet-console/keys');
    expect(list).toHaveLength(1);
    expect(list[0].label).toBe('RCR');
  });

  it('never calls the shadowed /wallets/keys path', async () => {
    const { fetchProviderKeys, fetchWalletSettings, fetchWalletAudit } = await import(
      '../../src/services/api/wallet-settings.js'
    );
    await fetchProviderKeys();
    await fetchWalletSettings('w-main');
    await fetchWalletAudit('w-main');
    expect(calls.some((c) => c.endsWith('/wallets/keys'))).toBe(false);
  });

  it('calls the RET-1012-G3/G5 manual pause, release, and state endpoints', async () => {
    const {
      fetchWalletState,
      pauseWallet,
      releaseWallet,
      pauseOtherWallets,
      releaseOtherWallets,
    } = await import('../../src/services/api/wallet-settings.js');
    await fetchWalletState('w-main');
    await pauseWallet('w-main', 'maintenance');
    await releaseWallet('w-main');
    await pauseOtherWallets('w-main');
    await releaseOtherWallets();
    expect(calls).toEqual([
      '/api/v1/wallets/w-main/state',
      '/api/v1/wallets/w-main/pause',
      '/api/v1/wallets/w-main/release',
      '/api/v1/wallet-console/pause-others',
      '/api/v1/wallet-console/release-others',
    ]);
  });

  it('calls the RET-1069 cockpit override list, set, and undo endpoints', async () => {
    const {
      fetchWalletOverrides,
      setWalletOverride,
      undoWalletOverride,
      overrideSwitchLabel,
      formatOverrideExpiry,
    } = await import('../../src/services/api/wallet-settings.js');
    await fetchWalletOverrides();
    await setWalletOverride('w-main', 'exempt_curfew', {
      enabled: true,
      expiry_mode: 'next_curfew',
    });
    await setWalletOverride('w-alibaba', 'bypass_peak_hours', {
      enabled: true,
      expiry_mode: 'manual',
    });
    await undoWalletOverride('audit-ovr-1');
    expect(calls).toEqual([
      '/api/v1/wallet-console/overrides',
      '/api/v1/wallets/w-main/overrides/exempt_curfew',
      '/api/v1/wallets/w-alibaba/overrides/bypass_peak_hours',
      '/api/v1/wallet-console/overrides/undo/audit-ovr-1',
    ]);
    expect(overrideSwitchLabel('exempt_curfew')).toBe('Exempt from curfew');
    expect(overrideSwitchLabel('exempt_daily_quota')).toBe('Exempt from daily quota');
    expect(overrideSwitchLabel('bypass_peak_hours')).toBe('Bypass Peak Hours');
    expect(overrideSwitchLabel('ignore_5h_pace')).toBe('Ignore 5-hour pace');
    expect(formatOverrideExpiry('manual', null)).toBe('until turned off');
    expect(formatOverrideExpiry('next_curfew', '2026-12-11T04:30:00.000Z')).toContain(
      'until next curfew',
    );
  });
});
