import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { BudgetDailyService, computeWalletPaceGear } from './budget-daily.service';
import { WalletConsoleService } from './wallet-console.service';
import { WalletOverridesService } from './wallet-overrides.service';

const TENANT = 'tenant-1';
const OWNER = 'user-1';

/**
 * A published RET-670-V3 governor state, verbatim shape. `usable_pct` is
 * deliberately NOT base+rollover here — the console must report the
 * governor's number as-is (no forked line math).
 */
const RATION_STATE = {
  updated_at: 1795286724.017969,
  last_status: {
    at: '2026-11-21T18:45:24Z',
    accounts: {
      'zai-max': {
        acct_keys: ['RCR', 'CCR'],
        denomination: 'credits',
        weekly_pool: 140000,
        spent_week_pct: 73.23,
        spent_today_pct: 4.0922,
        decision: {
          account: 'zai-max',
          allow: true,
          halt: false,
          usable_pct: 99.5,
          spent_today_pct: 4.0922,
          remaining_today_pct: 6.651842,
          base_pct: 10,
          rollover_pool_pct: 0.74409,
          floor_pct: 4,
          drain_day: false,
          drain_window: false,
          day_index: 0,
          day_number: 1,
          ration_model: 'owner-v3',
          weekly_headroom_pct: 85,
          five_h_headroom_pct: 19.8,
          reasons: ['OWNER line: base 10% + rollover 0.7441%'],
        },
      },
    },
  },
};

function writeRationFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ret720-ration-'));
  const file = join(dir, 'ration.json');
  writeFileSync(file, JSON.stringify(RATION_STATE), 'utf8');
  return file;
}

/** One wallet of the fake console, with the owner's own rules. */
interface FakeWallet {
  id: string;
  name: string;
  label: string;
  parked?: boolean;
  reserve_pct?: number | null;
  rollover_enabled?: boolean;
  cross_class_pause?: boolean;
}

function fakeConsole(wallets: FakeWallet[] = [{ id: 'wallet-1', name: 'MAIN', label: 'RCR' }]) {
  return {
    assertOwner: jest.fn(async () => undefined),
    listWallets: jest.fn(async () =>
      wallets.map((w) => ({
        wallet: {
          id: w.id,
          name: w.name,
          color: 'indigo',
          member_keys: [{ tenant_provider_id: `tp-${w.id}`, label: w.label, provider: 'zai' }],
        },
        settings: {
          wallet_id: w.id,
          tenant_id: TENANT,
          drain_day_enabled: true,
          priority: 100,
          parked: w.parked ?? false,
          kill_switch_fallback: false,
          daily_lines: null,
          reserve_pct: w.reserve_pct ?? null,
          rollover_enabled: w.rollover_enabled !== false,
          cross_class_pause: w.cross_class_pause ?? false,
          updated_at: '2026-11-21T00:00:00.000Z',
          updated_by_user_id: OWNER,
        },
      })),
    ),
  } as unknown as WalletConsoleService;
}

describe('BudgetDailyService (RET-720)', () => {
  const previous = process.env.MANIFEST_RET670_RATION_FILE;

  afterEach(() => {
    if (previous === undefined) delete process.env.MANIFEST_RET670_RATION_FILE;
    else process.env.MANIFEST_RET670_RATION_FILE = previous;
  });

  it('reports the governor numbers as-is (no forked line math)', async () => {
    process.env.MANIFEST_RET670_RATION_FILE = writeRationFile();
    const service = new BudgetDailyService(fakeConsole());
    const daily = await service.daily(TENANT, OWNER);
    expect(daily.available).toBe(true);
    const account = daily.accounts.find((a) => a.account === 'zai-max');
    expect(account).toBeTruthy();
    // usable_pct from the governor wins — NOT recomputed from base+rollover.
    expect(account?.allowed_today_pct).toBe(99.5);
    expect(account?.used_today_pct).toBe(4.0922);
    expect(account?.remaining_today_pct).toBe(6.651842);
    expect(account?.base_pct).toBe(10);
    expect(account?.rollover_pool_pct).toBe(0.74409);
    expect(account?.floor_pct).toBe(4);
  });

  it('maps wallet member keys onto the ration accounts', async () => {
    process.env.MANIFEST_RET670_RATION_FILE = writeRationFile();
    const service = new BudgetDailyService(fakeConsole());
    const daily = await service.daily(TENANT, OWNER);
    expect(daily.wallets[0].accounts).toEqual(['zai-max']);
  });

  it('reflects a parked wallet in the governor state (halted on the next tick)', async () => {
    process.env.MANIFEST_RET670_RATION_FILE = writeRationFile();
    const service = new BudgetDailyService(
      fakeConsole([{ id: 'wallet-1', name: 'MAIN', label: 'RCR', parked: true }]),
    );
    const daily = await service.daily(TENANT, OWNER);
    const account = daily.accounts.find((a) => a.account === 'zai-max');
    expect(account?.halted).toBe(true);
    expect(account?.halted_by_console).toBe(true);
    expect(account?.allow).toBe(false);
  });

  it('applies the owner reserve over the governor reserve', async () => {
    process.env.MANIFEST_RET670_RATION_FILE = writeRationFile();
    const service = new BudgetDailyService(
      fakeConsole([{ id: 'wallet-1', name: 'MAIN', label: 'RCR', reserve_pct: 4.3 }]),
    );
    const daily = await service.daily(TENANT, OWNER);
    const account = daily.accounts.find((a) => a.account === 'zai-max');
    expect(account?.reserve_pct).toBe(4.3);
    expect(account?.reasons.join(' ')).toContain('OWNER reserve 4.3%');
  });

  it('drops the rollover pool when the owner turns rollover off', async () => {
    process.env.MANIFEST_RET670_RATION_FILE = writeRationFile();
    const service = new BudgetDailyService(
      fakeConsole([{ id: 'wallet-1', name: 'MAIN', label: 'RCR', rollover_enabled: false }]),
    );
    const daily = await service.daily(TENANT, OWNER);
    const account = daily.accounts.find((a) => a.account === 'zai-max');
    expect(account?.rollover_pool_pct).toBe(0);
    expect(account?.reasons.join(' ')).toContain('OWNER rollover disabled');
  });

  it('pauses a cross-class wallet when another wallet is parked', async () => {
    process.env.MANIFEST_RET670_RATION_FILE = writeRationFile();
    const service = new BudgetDailyService(
      fakeConsole([
        { id: 'wallet-1', name: 'MAIN', label: 'RCR', parked: true },
        { id: 'wallet-2', name: 'MM', label: 'CCR', cross_class_pause: true },
      ]),
    );
    const daily = await service.daily(TENANT, OWNER);
    const account = daily.accounts.find((a) => a.account === 'zai-max');
    expect(account?.halted).toBe(true);
    expect(account?.halted_by_console).toBe(true);
  });

  it('degrades to an unavailable state when the governor state is missing', async () => {
    process.env.MANIFEST_RET670_RATION_FILE = join(tmpdir(), 'ret720-missing-ration.json');
    const service = new BudgetDailyService(fakeConsole());
    const daily = await service.daily(TENANT, OWNER);
    expect(daily.available).toBe(false);
    expect(daily.unavailable_reason).toBeTruthy();
    expect(daily.accounts.length).toBe(0);
  });

  it('attaches expected_left_pct, margin_pct, and pace_gear strictly independently per wallet (RET-1448)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ret1448-ration-'));
    const file = join(dir, 'ration.json');
    writeFileSync(
      file,
      JSON.stringify({
        updated_at: 1795286724.0,
        last_status: {
          at: '2026-12-29T18:00:00Z',
          accounts: {
            alibaba: {
              acct_keys: ['ALI'],
              spent_week_pct: 20,
              decision: {
                account: 'alibaba',
                allow: true,
                halt: false,
                day_number: 5,
                weekly_headroom_pct: 80,
                reasons: [],
              },
            },
            openai: {
              acct_keys: ['OAI'],
              spent_week_pct: 85,
              decision: {
                account: 'openai',
                allow: true,
                halt: false,
                day_number: 5,
                weekly_headroom_pct: 15,
                reasons: [],
              },
            },
          },
        },
      }),
      'utf8',
    );
    process.env.MANIFEST_RET670_RATION_FILE = file;

    const service = new BudgetDailyService(
      fakeConsole([
        { id: 'w-alibaba', name: 'ALIBABA', label: 'ALI' },
        { id: 'w-openai', name: 'OPENAI', label: 'OAI' },
      ]),
    );
    const daily = await service.daily(TENANT, OWNER);
    const alibaba = daily.wallets.find((w) => w.wallet_id === 'w-alibaba')!;
    const openai = daily.wallets.find((w) => w.wallet_id === 'w-openai')!;

    // Alibaba defaults to 30-day monthly pool (day 5/30 -> 25 remaining -> 83.33% expected -> margin -3.33 -> normal);
    // OpenAI is 7-day weekly pool (day 5/7 -> 2 remaining -> 28.57% expected -> margin -13.57 -> conserve).
    expect(alibaba.expected_left_pct).toBe(83.33);
    expect(alibaba.margin_pct).toBe(-3.33);
    expect(alibaba.pace_gear).toBe('normal');

    expect(openai.expected_left_pct).toBe(28.57);
    expect(openai.margin_pct).toBe(-13.57);
    expect(openai.pace_gear).toBe('conserve');
  });

  it('handles 30-day Alibaba monthly pool and 7-day OpenAI weekly pool accurately (RET-1448 P1-2)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ret1448-monthly-'));
    const file = join(dir, 'ration.json');
    writeFileSync(
      file,
      JSON.stringify({
        updated_at: 1795286724.0,
        last_status: {
          at: '2026-12-29T18:00:00Z',
          accounts: {
            'alibaba-day25': {
              acct_keys: ['ALI25'],
              decision: {
                account: 'alibaba-day25',
                day_number: 25,
                total_days: 30,
                remaining_days: 6,
                weekly_headroom_pct: 31.94,
              },
            },
            'alibaba-day10': {
              acct_keys: ['ALI10'],
              decision: {
                account: 'alibaba-day10',
                day_number: 10,
                total_days: 30,
                weekly_headroom_pct: 10,
              },
            },
            'openai-day1': {
              acct_keys: ['OAI1'],
              decision: {
                account: 'openai-day1',
                day_number: 1,
                total_days: 7,
                weekly_headroom_pct: 84.0,
              },
            },
            'openai-day2': {
              acct_keys: ['OAI2'],
              decision: {
                account: 'openai-day2',
                day_number: 2,
                total_days: 7,
                weekly_headroom_pct: 85.0,
              },
            },
          },
        },
      }),
      'utf8',
    );
    process.env.MANIFEST_RET670_RATION_FILE = file;

    const service = new BudgetDailyService(
      fakeConsole([
        { id: 'w-ali-25', name: 'ALIBABA (Qwen Personal Pro)', label: 'ALI25' },
        { id: 'w-ali-10', name: 'ALIBABA', label: 'ALI10' },
        { id: 'w-oai-1', name: 'CODEX (OpenAI Pro 100)', label: 'OAI1' },
        { id: 'w-oai-2', name: 'OPENAI', label: 'OAI2' },
      ]),
    );
    const daily = await service.daily(TENANT, OWNER);

    const ali25 = daily.wallets.find((w) => w.wallet_id === 'w-ali-25')!;
    expect(ali25.expected_left_pct).toBe(20);
    expect(ali25.margin_pct).toBe(11.94);
    expect(ali25.pace_gear).toBe('cruise');

    const ali10 = daily.wallets.find((w) => w.wallet_id === 'w-ali-10')!;
    expect(ali10.expected_left_pct).toBe(66.67);
    expect(ali10.margin_pct).toBe(-56.67);
    expect(ali10.pace_gear).toBe('conserve');

    const oai1 = daily.wallets.find((w) => w.wallet_id === 'w-oai-1')!;
    expect(oai1.expected_left_pct).toBe(85.71);
    expect(oai1.margin_pct).toBe(-1.71);
    expect(oai1.pace_gear).toBe('normal');

    const oai2 = daily.wallets.find((w) => w.wallet_id === 'w-oai-2')!;
    expect(oai2.expected_left_pct).toBe(71.43);
    expect(oai2.margin_pct).toBe(13.57);
    expect(oai2.pace_gear).toBe('cruise');
  });

  it('degrades fail-closed when overrides.listOverrides rejects so /budgets/daily never 500s (RET-1448 P1-3)', async () => {
    process.env.MANIFEST_RET670_RATION_FILE = writeRationFile();
    const brokenOverrides = {
      listOverrides: jest.fn(async () => {
        throw new Error('relation "wallet_overrides" does not exist');
      }),
    } as unknown as WalletOverridesService;

    const service = new BudgetDailyService(fakeConsole(), brokenOverrides);
    const daily = await service.daily(TENANT, OWNER);
    expect(daily.available).toBe(true);
    expect(daily.wallets).toHaveLength(1);
    expect(brokenOverrides.listOverrides).toHaveBeenCalledTimes(1);
  });

  it('forces cruise only for a wallet with active exempt_daily_quota without affecting other wallets (RET-1448)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ret1448-exempt-'));
    const file = join(dir, 'ration.json');
    writeFileSync(
      file,
      JSON.stringify({
        updated_at: 1795286724.0,
        last_status: {
          at: '2026-12-29T18:00:00Z',
          accounts: {
            alibaba: {
              acct_keys: ['ALI'],
              decision: { account: 'alibaba', day_number: 5, weekly_headroom_pct: 20 },
            },
            openai: {
              acct_keys: ['OAI'],
              decision: { account: 'openai', day_number: 5, weekly_headroom_pct: 20 },
            },
          },
        },
      }),
      'utf8',
    );
    process.env.MANIFEST_RET670_RATION_FILE = file;

    const fakeOverrides = {
      listOverrides: jest.fn(async () => ({
        wallets: [],
        active: [
          {
            wallet_id: 'w-alibaba',
            wallet_name: 'ALIBABA',
            switch_key: 'exempt_daily_quota',
            enabled: true,
          },
        ],
        active_overrides: {},
        active_count: 1,
        published_at: '2026-12-29T18:00:00Z',
      })),
    } as unknown as WalletOverridesService;

    const service = new BudgetDailyService(
      fakeConsole([
        { id: 'w-alibaba', name: 'ALIBABA', label: 'ALI' },
        { id: 'w-openai', name: 'OPENAI', label: 'OAI' },
      ]),
      fakeOverrides,
    );
    const daily = await service.daily(TENANT, OWNER);
    expect(daily.wallets.find((w) => w.wallet_id === 'w-alibaba')?.pace_gear).toBe('cruise');
    expect(daily.wallets.find((w) => w.wallet_id === 'w-openai')?.pace_gear).toBe('conserve');
  });
});

describe('computeWalletPaceGear (RET-1448)', () => {
  it('computes cruise, normal, and conserve accurately and guards totalDays <= 0', () => {
    const alibaba = computeWalletPaceGear({
      actualLeftPct: 75,
      remainingDays: 3,
      totalDays: 7,
      exemptDailyQuota: false,
    });
    expect(alibaba).toEqual({
      expected_left_pct: 42.86,
      margin_pct: 32.14,
      pace_gear: 'cruise',
    });

    const openai = computeWalletPaceGear({
      actualLeftPct: 25,
      remainingDays: 3,
      totalDays: 7,
      exemptDailyQuota: false,
    });
    expect(openai).toEqual({
      expected_left_pct: 42.86,
      margin_pct: -17.86,
      pace_gear: 'conserve',
    });

    const normal = computeWalletPaceGear({
      actualLeftPct: 45,
      remainingDays: 3,
      totalDays: 7,
      exemptDailyQuota: false,
    });
    expect(normal).toEqual({
      expected_left_pct: 42.86,
      margin_pct: 2.14,
      pace_gear: 'normal',
    });

    const exempt = computeWalletPaceGear({
      actualLeftPct: 10,
      remainingDays: 5,
      totalDays: 7,
      exemptDailyQuota: true,
    });
    expect(exempt.pace_gear).toBe('cruise');

    const zeroDays = computeWalletPaceGear({
      actualLeftPct: 50,
      remainingDays: 2,
      totalDays: 0,
      exemptDailyQuota: false,
    });
    expect(zeroDays).toEqual({
      expected_left_pct: 0,
      margin_pct: 50,
      pace_gear: 'cruise',
    });
  });
});
