import { QuotaBoardService } from './quota-board.service';
import { WalletConsoleService } from './wallet-console.service';
import { WalletOverridesService } from './wallet-overrides.service';

const TENANT = 'tenant-1';
const OWNER = 'user-1';

function fakeQuota(overrides: Record<string, unknown> = {}) {
  return {
    tick: jest.fn(async () => undefined),
    snapshot: jest.fn(() => ({
      labels: {
        RCR: {
          label: 'RCR',
          five_h_pct_left: 42,
          weekly_pct_left: 71,
          five_h_reset_at: '2026-11-21T20:00:00.000Z',
          weekly_reset_at: '2026-11-27T23:13:10.000Z',
          plan_level: 'max',
          subscription_status: 'active',
          seen_at: new Date().toISOString(),
          error: null,
        },
      },
      polled_at: new Date().toISOString(),
      polls: 3,
      poll_errors: 0,
      ...overrides,
    })),
  };
}

function fakeConsole(settings: Record<string, unknown> = {}) {
  return {
    assertOwner: jest.fn(async () => undefined),
    listWallets: jest.fn(async () => [
      {
        wallet: {
          id: 'wallet-1',
          name: 'MAIN',
          color: 'indigo',
          member_keys: [{ tenant_provider_id: 'tp-1', label: 'RCR', provider: 'zai' }],
        },
        settings: {
          wallet_id: 'wallet-1',
          tenant_id: TENANT,
          drain_day_enabled: true,
          priority: 100,
          parked: false,
          kill_switch_fallback: false,
          daily_lines: null,
          updated_at: '2026-11-21T00:00:00.000Z',
          updated_by_user_id: OWNER,
          ...settings,
        },
      },
    ]),
  } as unknown as WalletConsoleService;
}

describe('QuotaBoardService (RET-720)', () => {
  it('forces a fresh provider-own poll before serving numbers', async () => {
    const quota = fakeQuota();
    const service = new QuotaBoardService(quota as never, fakeConsole());
    const board = await service.board(TENANT, OWNER);
    expect(quota.tick).toHaveBeenCalledTimes(1);
    expect(board.wallets.length).toBe(1);
    expect(board.wallets[0].keys[0].five_h_pct_left).toBe(42);
    expect(board.wallets[0].keys[0].weekly_pct_left).toBe(71);
    expect(board.wallets[0].keys[0].seen_at).toBeTruthy();
    expect(board.wallets[0].keys[0].stale).toBe(false);
  });

  it('flags an old reading as stale instead of serving it as live', async () => {
    const staleAt = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const quota = fakeQuota({
      labels: {
        RCR: {
          label: 'RCR',
          five_h_pct_left: 42,
          weekly_pct_left: 71,
          five_h_reset_at: null,
          weekly_reset_at: null,
          plan_level: null,
          subscription_status: null,
          seen_at: staleAt,
          error: null,
        },
      },
    });
    const service = new QuotaBoardService(quota as never, fakeConsole());
    const board = await service.board(TENANT, OWNER);
    expect(board.wallets[0].keys[0].stale).toBe(true);
    expect(board.wallets[0].keys[0].seen_at).toBe(staleAt);
  });

  it('serves the last snapshot and marks the feed stale when the live poll fails', async () => {
    const quota = fakeQuota();
    quota.tick.mockRejectedValueOnce(new Error('monitor down'));
    const service = new QuotaBoardService(quota as never, fakeConsole());
    const board = await service.board(TENANT, OWNER);
    expect(board.stale_feed).toBe(true);
    expect(board.wallets.length).toBe(1);
  });

  it('marks a parked wallet halted', async () => {
    const quota = fakeQuota();
    const service = new QuotaBoardService(quota as never, fakeConsole({ parked: true }));
    const board = await service.board(TENANT, OWNER);
    expect(board.wallets[0].halted).toBe(true);
    expect(board.wallets[0].keys[0].halted).toBe(true);
  });

  it('computes independent pace_gear per wallet (Alibaba cruise while OpenAI conserve, RET-1448)', async () => {
    const now = Date.now();
    const inThreeDays = new Date(now + 3 * 24 * 60 * 60 * 1000).toISOString();
    const quota = fakeQuota({
      labels: {
        ALI: {
          label: 'ALI',
          five_h_pct_left: 90,
          weekly_pct_left: 80,
          five_h_reset_at: null,
          weekly_reset_at: inThreeDays,
          plan_level: 'pro',
          subscription_status: 'active',
          seen_at: new Date(now).toISOString(),
          error: null,
        },
        OAI: {
          label: 'OAI',
          five_h_pct_left: 20,
          weekly_pct_left: 15,
          five_h_reset_at: null,
          weekly_reset_at: inThreeDays,
          plan_level: 'pro',
          subscription_status: 'active',
          seen_at: new Date(now).toISOString(),
          error: null,
        },
      },
    });
    const consoleSvc = {
      assertOwner: jest.fn(async () => undefined),
      listWallets: jest.fn(async () => [
        {
          wallet: {
            id: 'w-alibaba',
            name: 'ALIBABA',
            color: 'amber',
            member_keys: [{ tenant_provider_id: 'tp-ali', label: 'ALI', provider: 'alibaba' }],
          },
          settings: {
            wallet_id: 'w-alibaba',
            tenant_id: TENANT,
            drain_day_enabled: false,
            priority: 100,
            parked: false,
            kill_switch_fallback: false,
            daily_lines: null,
            updated_at: new Date(now).toISOString(),
            updated_by_user_id: OWNER,
          },
        },
        {
          wallet: {
            id: 'w-openai',
            name: 'OPENAI',
            color: 'emerald',
            member_keys: [{ tenant_provider_id: 'tp-oai', label: 'OAI', provider: 'openai' }],
          },
          settings: {
            wallet_id: 'w-openai',
            tenant_id: TENANT,
            drain_day_enabled: false,
            priority: 200,
            parked: false,
            kill_switch_fallback: false,
            daily_lines: null,
            updated_at: new Date(now).toISOString(),
            updated_by_user_id: OWNER,
          },
        },
      ]),
    } as unknown as WalletConsoleService;

    const service = new QuotaBoardService(quota as never, consoleSvc);
    const board = await service.board(TENANT, OWNER);
    const alibaba = board.wallets.find((w) => w.wallet_id === 'w-alibaba')!;
    const openai = board.wallets.find((w) => w.wallet_id === 'w-openai')!;
    expect(alibaba.pace_gear).toBe('cruise');
    expect(openai.pace_gear).toBe('conserve');
    expect(alibaba.margin_pct).toBeGreaterThanOrEqual(8);
    expect(openai.margin_pct).toBeLessThan(-5);
  });

  it('uses 30-day window for Alibaba monthly reset and degrades fail-closed when overrides table fails (RET-1448 P1-2/P1-3)', async () => {
    const now = Date.now();
    const inSixDays = new Date(now + 6 * 24 * 60 * 60 * 1000).toISOString();
    const quota = fakeQuota({
      labels: {
        ALI: {
          label: 'ALI',
          five_h_pct_left: 90,
          weekly_pct_left: 31.94,
          five_h_reset_at: null,
          weekly_reset_at: inSixDays,
          plan_level: 'pro',
          subscription_status: 'active',
          seen_at: new Date(now).toISOString(),
          error: null,
        },
      },
    });
    const consoleSvc = {
      assertOwner: jest.fn(async () => undefined),
      listWallets: jest.fn(async () => [
        {
          wallet: {
            id: 'w-alibaba',
            name: 'ALIBABA (Qwen Personal Pro)',
            color: 'amber',
            member_keys: [{ tenant_provider_id: 'tp-ali', label: 'ALI', provider: 'alibaba' }],
          },
          settings: {
            wallet_id: 'w-alibaba',
            tenant_id: TENANT,
            drain_day_enabled: false,
            priority: 100,
            parked: false,
            kill_switch_fallback: false,
            daily_lines: null,
            updated_at: new Date(now).toISOString(),
            updated_by_user_id: OWNER,
          },
        },
      ]),
    } as unknown as WalletConsoleService;

    const brokenOverrides = {
      listOverrides: jest.fn(async () => {
        throw new Error('relation "wallet_overrides" does not exist');
      }),
    } as unknown as WalletOverridesService;

    const service = new QuotaBoardService(quota as never, consoleSvc, brokenOverrides);
    const board = await service.board(TENANT, OWNER);
    const alibaba = board.wallets[0];
    // 6 days remaining out of 30 -> 20% expected -> 31.94 - 20 = +11.94 -> cruise!
    expect(alibaba.expected_left_pct).toBeCloseTo(20, 0);
    expect(alibaba.margin_pct).toBeGreaterThanOrEqual(10);
    expect(alibaba.pace_gear).toBe('cruise');
    expect(brokenOverrides.listOverrides).toHaveBeenCalledTimes(1);
  });
});
