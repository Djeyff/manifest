/**
 * RET-856-A — the ONE-feed mapper: the fixture state table + the RET-856 KPI
 * contract. Fixtures are COPIES of the live state-file shapes (RET-856-A
 * field map: ret670-ration / provider-clocks / ret670-enforce-tick /
 * ret670-verdict / ret844-wallet-state / ret854-cap-applier), read through
 * the env-overridable source paths exactly as prod reads them.
 */
import { mkdtempSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Repository } from 'typeorm';
import { Wallet, WalletMember } from '../../entities/wallet.entity';
import { TenantProvider } from '../../entities/tenant-provider.entity';
import { WalletSettings } from '../../entities/wallet-settings.entity';
import { WalletOwnerIntent } from '../../entities/wallet-owner-intent.entity';
import { WalletConsoleService } from './wallet-console.service';
import { WalletOverview, WalletOverviewService } from './overview.service';

const NOW = 1796330000; // fixed epoch seconds; staleness is mtime-based, not wall-clock based

/** A live-shaped ret670-ration decision (RET-857 pace fields in). */
function rationDecision(
  account: string,
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    account,
    allow: true,
    halt: false,
    paused_by_owner: false,
    v42_parked: false,
    drain_window: false,
    drain_day: false,
    pace_dry_flag: false,
    pace_mode: 'NORMAL',
    pace_paused: false,
    pace_target_pct_per_hour: 0.96,
    pace_window_end_epoch: NOW + 4900,
    pace_window_minutes_left: 81.7,
    pace_basis: 'NORMAL — daily quota paced to the working day, just in time before curfew',
    v42_spendable_today_pct: 10,
    v42_left_today_pct: 5.77,
    spent_today_pct: 4.23,
    v42_read_at: '2026-12-03T18:05:40Z',
    day_unlocks_at_iso: '2026-12-04T18:05:33Z',
    rollover_pool_pct: 0,
    reserve_locked_total_pct: 25.71,
    reserve_unlocked_pct: 0,
    reserve_unlocked_for_day: false,
    reserve_unlocked_at: null,
    reserve_unlocked_day_number: null,
    reasons: ['V4.2 owner-chained: day-start left 29.0000% (provider week_left)'],
    ...over,
  };
}

function healthyRationAccounts(): Record<
  string,
  { acct_keys: string[]; decision: Record<string, unknown> }
> {
  return {
    'zai-max': { acct_keys: ['RCR', 'CCR'], decision: rationDecision('zai-max') },
    'zai-pro': {
      acct_keys: ['RCR Backup', 'CCR Backup'],
      decision: rationDecision('zai-pro', { pace_mode: 'DRY' }), // mirrors live Backup
    },
    minimax: {
      acct_keys: ['RCR MM', 'CCR MM'],
      decision: rationDecision('minimax', {
        v42_left_today_pct: 40.0,
        spent_today_pct: 9.5,
        reserve_locked_total_pct: 8.57,
      }),
    },
  };
}

function healthyClocks(): Record<string, { labels: Record<string, Record<string, unknown>> }> {
  const label = (fiveH: number, week: number, reset: string) => ({
    five_h_pct_left: fiveH,
    five_h_reset_at: reset,
    weekly_pct_left: week,
    weekly_reset_at: '2026-12-04T23:13:00Z',
    seen_at: '2026-12-03T18:04:00Z',
  });
  return {
    'zai-max': {
      labels: {
        RCR: label(83.0, 31.0, '2026-12-02T15:05:00Z'),
        CCR: label(83.0, 31.0, '2026-12-02T15:05:00Z'),
      },
    },
    'zai-pro': {
      labels: {
        'RCR Backup': label(16.0, 40.38, '2026-12-02T17:10:00Z'),
        'CCR Backup': label(16.0, 40.38, '2026-12-02T17:10:00Z'),
      },
    },
    minimax: {
      labels: {
        'RCR MM': label(92.0, 56.98, '2026-12-02T19:40:00Z'),
        'CCR MM': label(92.0, 56.98, '2026-12-02T19:40:00Z'),
      },
    },
  };
}

function healthyTickAccounts(): Record<string, Record<string, unknown>> {
  const entry = (account: string, spentWeek: number, over: Record<string, unknown> = {}) => ({
    account,
    denomination: 'credits',
    weekly_pool: 140000,
    spent_week_pct: spentWeek,
    spent_today_pct: 4.2,
    acct_keys: [],
    decision: {
      account,
      allow: true,
      halt: false,
      paused_by_owner: false,
      v42_parked: false,
      v41_parked: false,
      own_day_flip_at: null,
      owner_intent: null,
      drain_window: false,
      drain_day: false,
      reasons: [
        'PROVIDER WINDOW BINDING: no provider window binds the final stretch yet',
        'V4.2 owner-chained: day-start left 29.0000% (provider week_left)',
      ],
      ...over,
    },
  });
  return {
    'zai-max': entry('zai-max', 76.0188),
    'zai-pro': entry('zai-pro', 159.6244), // live: gateway-attempted count over 100% on Backup
    minimax: entry('minimax', 43.022),
  };
}

function healthyVerdict(): Record<string, Record<string, unknown>> {
  return {
    big: {
      binding_wallet: 'zai-pro',
      chain: ['zai-max', 'zai-pro'],
      even_pace_line_pct_per_hour: 11.26,
      measured_burn_pct_per_hour: 0.0,
    },
    volume: {
      binding_wallet: 'minimax',
      chain: ['minimax', 'zai-max', 'zai-pro'],
      even_pace_line_pct_per_hour: 5.63,
      measured_burn_pct_per_hour: 0.0,
    },
  };
}

interface Scenario {
  rationAccounts?: Record<string, { acct_keys: string[]; decision: Record<string, unknown> }>;
  tickAccounts?: Record<string, Record<string, unknown>>;
  tickMissing?: boolean;
  clocksMissing?: boolean;
  clocksAgeSeconds?: number;
  walletState?: Record<string, unknown>;
  applierRows?: Array<Record<string, unknown>>;
}

const ENV_BY_KIND: Record<string, string> = {
  ration: 'MANIFEST_RET670_RATION_FILE',
  clocks: 'MANIFEST_PROVIDER_CLOCKS_FILE',
  tick: 'MANIFEST_RET670_ENFORCE_TICK_FILE',
  verdict: 'MANIFEST_RET670_VERDICT_FILE',
  wallet_state: 'MANIFEST_RET844_WALLET_STATE_FILE',
  pace_sample: 'MANIFEST_RET854_CAP_APPLIER_FILE',
};

function buildState(sc: Scenario = {}): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), 'ret856a-feed-'));
  writeFileSync(
    join(dir, 'ration.json'),
    JSON.stringify({
      updated_at: NOW,
      last_status: {
        at: '2026-12-03T18:05:40Z',
        day_start_utc: '10:05',
        architect_wallet: 'zai-pro',
        architect_locked: false,
        architect_lockout_basis: 'architect seat rides the big chain',
        accounts: sc.rationAccounts ?? healthyRationAccounts(),
      },
    }),
    'utf8',
  );
  if (!sc.clocksMissing) {
    const p = join(dir, 'clocks.json');
    writeFileSync(p, JSON.stringify({ wallets: healthyClocks() }), 'utf8');
    if (sc.clocksAgeSeconds) {
      const t = new Date(Date.now() - sc.clocksAgeSeconds * 1000);
      utimesSync(p, t, t);
    }
  }
  writeFileSync(
    join(dir, 'tick.json'),
    JSON.stringify({
      updated_at: '2026-12-03T18:05:40Z',
      last_decisions: sc.tickAccounts ?? healthyTickAccounts(),
    }),
    'utf8',
  );
  writeFileSync(
    join(dir, 'verdict.json'),
    JSON.stringify({ tick_ts: '2026-12-03T13:41:09Z', lane_chains: healthyVerdict() }),
    'utf8',
  );
  writeFileSync(
    join(dir, 'wallet-state.json'),
    JSON.stringify(
      sc.walletState ?? {
        state: 'BACKUP_PRIMARY',
        last_flip_at: '2026-12-02T23:21:01Z',
        flips_today: 8,
        both_dry_pinged_at: null,
      },
    ),
    'utf8',
  );
  const applierRows = sc.applierRows ?? [
    { event: 'apply', ts: '2026-12-03T13:39:00Z' },
    {
      event: 'pace_sample',
      ts: '2026-12-03T13:40:44Z',
      pct_left: 32.0,
      burn_per_min: 0.3003,
      budget_per_min: 0.4231,
      minutes_left: 75.6,
      cap: 6,
    },
  ];
  writeFileSync(
    join(dir, 'applier.jsonl'),
    applierRows.map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8',
  );
  return {
    [ENV_BY_KIND.ration]: join(dir, 'ration.json'),
    [ENV_BY_KIND.clocks]: sc.clocksMissing
      ? join(dir, 'absent-clocks.json')
      : join(dir, 'clocks.json'),
    [ENV_BY_KIND.tick]: sc.tickMissing ? join(dir, 'absent-tick.json') : join(dir, 'tick.json'),
    [ENV_BY_KIND.verdict]: join(dir, 'verdict.json'),
    [ENV_BY_KIND.wallet_state]: join(dir, 'wallet-state.json'),
    [ENV_BY_KIND.pace_sample]: join(dir, 'applier.jsonl'),
  };
}

/** Stub TypeORM repos: MAIN/BACKUP/MM bound to the ration accounts, + one wallet with no governor account. */
function feedService(env: Record<string, string>): WalletOverviewService {
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  const wallets = [
    { id: 'w-main', name: 'MAIN', color: 'indigo' },
    { id: 'w-backup', name: 'BACKUP', color: 'amber' },
    { id: 'w-mm', name: 'MM', color: 'teal' },
    { id: 'w-gem', name: 'GEMINI', color: 'blue' }, // no ration account -> skipped
  ];
  const keys = [
    { id: 'k-rcr', label: 'RCR', is_active: true },
    { id: 'k-ccr', label: 'CCR', is_active: true },
    { id: 'k-rb', label: 'RCR Backup', is_active: true },
    { id: 'k-cb', label: 'CCR Backup', is_active: true },
    { id: 'k-rm', label: 'RCR MM', is_active: true },
    { id: 'k-cm', label: 'CCR MM', is_active: true },
    { id: 'k-gem', label: 'RCR GEM', is_active: true },
  ];
  const members = [
    { wallet_id: 'w-main', tenant_provider_id: 'k-rcr', account: 'm1' },
    { wallet_id: 'w-main', tenant_provider_id: 'k-ccr', account: 'm2' },
    { wallet_id: 'w-backup', tenant_provider_id: 'k-rb', account: 'm3' },
    { wallet_id: 'w-backup', tenant_provider_id: 'k-cb', account: 'm4' },
    { wallet_id: 'w-mm', tenant_provider_id: 'k-rm', account: 'm5' },
    { wallet_id: 'w-mm', tenant_provider_id: 'k-cm', account: 'm6' },
    { wallet_id: 'w-gem', tenant_provider_id: 'k-gem', account: 'm7' },
  ];
  const walletRepo = { find: jest.fn(async () => wallets) } as unknown as Repository<Wallet>;
  const memberRepo = { find: jest.fn(async () => members) } as unknown as Repository<WalletMember>;
  const providerRepo = { find: jest.fn(async () => keys) } as unknown as Repository<TenantProvider>;
  const settingsRepo = {
    find: jest.fn(async () => [] as WalletSettings[]),
  } as unknown as Repository<WalletSettings>;
  const intentRepo = {
    findOne: jest.fn(async () => null),
  } as unknown as Repository<WalletOwnerIntent>;
  const consoleSvc = {
    assertOwner: jest.fn(async () => undefined),
  } as unknown as WalletConsoleService;
  return new WalletOverviewService(
    walletRepo,
    memberRepo,
    providerRepo,
    settingsRepo,
    intentRepo,
    consoleSvc,
  );
}

const ENV_KEYS = Object.values(ENV_BY_KIND);
afterEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
});

async function healthyFeed(): Promise<WalletOverview[]> {
  const feed = await feedService(buildState()).overview('tenant-1', 'user-1');
  return feed.wallets;
}

describe('WalletOverviewService — the RET-856 KPI contract (healthy fixture)', () => {
  it('answers MAIN, BACKUP, MM (the governor accounts; wallets without one are skipped)', async () => {
    const wallets = await healthyFeed();
    expect(wallets.map((w) => w.wallet)).toEqual(['MAIN', 'BACKUP', 'MM']);
  });

  it('every KPI of the RET-856 table is non-null for all three wallets', async () => {
    const wallets = await healthyFeed();
    for (const w of wallets) {
      // 5h window (provider basis)
      expect(w.five_h.pct_left).not.toBeNull();
      expect(w.five_h.reset_at).not.toBeNull();
      // week (SAME provider basis; spent = 100 - left)
      expect(w.week.pct_left).not.toBeNull();
      expect(w.week.reset_at).not.toBeNull();
      expect(w.week.spent_pct_provider).not.toBeNull();
      // day (LEFT TODAY, never "room"; work-day anchor separate)
      expect(w.day.line_pct).not.toBeNull();
      expect(w.day.spent_today_pct).not.toBeNull();
      expect(w.day.left_today_pct).not.toBeNull();
      expect(w.day.own_reset_at).not.toBeNull();
      expect(w.day.work_day_start_utc).toBe('10:05');
      // reserve + rollover
      expect(w.reserve.locked_pct).not.toBeNull();
      expect(typeof w.reserve.unlocked_flag).toBe('boolean');
      expect(w.rollover.pool_pct).not.toBeNull();
      // pace (RET-857 published fields)
      expect(w.pace.mode).not.toBeNull();
      expect(w.pace.target_pct_per_hour).not.toBeNull();
      expect(w.pace.window_end_at).not.toBeNull();
      expect(w.pace.window_minutes_left).not.toBeNull();
      // verdict (the governor's own, read — never re-derived)
      expect(w.verdict.allow).not.toBeNull();
      expect(w.verdict.status).not.toBeNull();
      expect(w.verdict.reason_class).not.toBeNull();
      // gateway-attempted count lives under its own name, not in the week bar
      expect(w.attempted_week_pct_gateway.pct).not.toBeNull();
    }
  });

  it('every pct block carries its basis + read time + source', async () => {
    const wallets = await healthyFeed();
    for (const w of wallets) {
      for (const blk of [w.five_h, w.week, w.day, w.reserve, w.rollover]) {
        expect(blk.basis).toBeTruthy();
        expect(blk.read_at).toBeTruthy();
        expect(blk.source).toBeTruthy();
      }
      expect(w.five_h.basis).toContain('provider');
      expect(w.week.basis).toContain('provider');
    }
  });

  it('one basis per bar: gateway-attempted weekly count keeps its own name (live Backup reads 159.6%)', async () => {
    const wallets = await healthyFeed();
    const main = wallets.find((w) => w.wallet === 'MAIN')!;
    expect(main.week.spent_pct_provider).toBe(69); // 100 - provider weekly_left 31
    expect(main.attempted_week_pct_gateway.pct).toBe(76.0188); // retries at face value
    expect(main.attempted_week_pct_gateway.basis).toContain('gateway-attempted');
    const backup = wallets.find((w) => w.wallet === 'BACKUP')!;
    expect(backup.attempted_week_pct_gateway.pct).toBe(159.6244); // >100%, kept out of the bar
    expect(backup.week.spent_pct_provider).toBeCloseTo(59.62, 1); // provider basis: 100 - 40.38
  });

  it('routing + meta ride the same feed: wallet state, chains, pace sample, per-source flags', async () => {
    const feed = await feedService(buildState()).overview('tenant-1', 'user-1');
    expect(feed.routing.wallet_state.state).toBe('BACKUP_PRIMARY');
    expect(feed.routing.wallet_state.flips_today).toBe(8);
    expect(feed.routing.chains.big?.chain).toEqual(['zai-max', 'zai-pro']);
    expect(feed.routing.chains.big?.binding_wallet).toBe('zai-pro');
    expect(feed.routing.chains.volume?.even_pace_line_pct_per_hour).not.toBeNull();
    expect(feed.routing.pace_sample.burn_per_min).toBe(0.3003);
    expect(feed.architect.wallet).toBe('zai-pro');
    expect(feed.architect.locked).toBe(false);
    for (const s of Object.values(feed.meta.sources)) {
      expect(s.available).toBe(true);
      expect(s.stale).toBe(false);
    }
    expect(feed.tick_at).toBeTruthy();
  });
});

describe('WalletOverviewService — fixture state table (verdict + pace per state)', () => {
  it('owner pause: paused_by_owner wins the verdict; pace paused with a 0 target', async () => {
    const ration = healthyRationAccounts();
    ration['zai-max'] = {
      acct_keys: ['RCR', 'CCR'],
      decision: rationDecision('zai-max', {
        paused_by_owner: true,
        pace_paused: true,
        pace_target_pct_per_hour: 0.0,
      }),
    };
    const tick = healthyTickAccounts();
    const entry = tick['zai-max'] as { decision: Record<string, unknown> };
    entry.decision = { ...entry.decision, paused_by_owner: true };
    const feed = await feedService(
      buildState({ rationAccounts: ration, tickAccounts: tick }),
    ).overview('tenant-1', 'user-1');
    const main = feed.wallets.find((w) => w.wallet === 'MAIN')!;
    expect(main.verdict.status).toBe('owner_pause');
    expect(main.verdict.reason_class).toBe('owner_pause');
    expect(main.pace.paused).toBe(true);
    expect(main.pace.target_pct_per_hour).toBe(0);
  });

  it('owner drain: drain_window (+ DRY pace flag) reads owner_drain, not a halt', async () => {
    const ration = healthyRationAccounts();
    ration['zai-max'] = {
      acct_keys: ['RCR', 'CCR'],
      decision: rationDecision('zai-max', {
        pace_dry_flag: true,
        pace_mode: 'DRY',
        drain_window: true,
      }),
    };
    const feed = await feedService(buildState({ rationAccounts: ration })).overview(
      'tenant-1',
      'user-1',
    );
    const main = feed.wallets.find((w) => w.wallet === 'MAIN')!;
    expect(main.verdict.status).toBe('owner_drain');
    expect(main.verdict.reason_class).toBe('owner_drain');
    expect(main.pace.mode).toBe('DRY');
    expect(main.pace.dry_flag).toBe(true);
  });

  it('parked: v42_parked reads parked / ok — never a halt', async () => {
    const tick = healthyTickAccounts();
    const entry = tick['zai-max'] as { decision: Record<string, unknown> };
    entry.decision = { ...entry.decision, v42_parked: true };
    const feed = await feedService(buildState({ tickAccounts: tick })).overview(
      'tenant-1',
      'user-1',
    );
    const main = feed.wallets.find((w) => w.wallet === 'MAIN')!;
    expect(main.verdict.status).toBe('parked');
    expect(main.verdict.reason_class).toBe('ok');
  });

  it('parked (LIVE shape): allow=false + halt + v42_parked + own_day_flip_at -> parked WITH park_until', async () => {
    // The live MAIN shape at 19:5xZ: the governor publishes a parked wallet
    // as allow=false, halt=true, v42_parked=true and own_day_flip_at = the
    // instant it is parked UNTIL. Classifying it as a plain "halt" lost the
    // owner's "parked until hh:mm SDQ" KPI (review round 1).
    const tick = healthyTickAccounts();
    const entry = tick['zai-max'] as { decision: Record<string, unknown> };
    entry.decision = {
      ...entry.decision,
      allow: false,
      halt: true,
      v42_parked: true,
      own_day_flip_at: '2026-12-03T23:13:10Z',
      reasons: [
        'VERDICT: published left today -34.957066% <= 0 -> HALT (allow=False); exactly zero spendable = parked',
        "PARK DIRECTIVE: the wallet is out of TODAY's owner room (published left <= 0) -> park until its own next day flip",
      ],
    };
    const feed = await feedService(buildState({ tickAccounts: tick })).overview(
      'tenant-1',
      'user-1',
    );
    const main = feed.wallets.find((w) => w.wallet === 'MAIN')!;
    expect(main.verdict.status).toBe('parked');
    expect(main.verdict.park_until).toBe('2026-12-03T23:13:10Z');
    expect(main.verdict.reason_class).toBe('line_empty'); // out of today's room
    expect(main.verdict.reason).toContain('PARK DIRECTIVE');
    expect(main.verdict.allow).toBe(false);
  });

  it('owner pause still beats a parked wallet (no park_until)', async () => {
    const tick = healthyTickAccounts();
    const entry = tick['zai-max'] as { decision: Record<string, unknown> };
    entry.decision = {
      ...entry.decision,
      allow: false,
      halt: true,
      v42_parked: true,
      paused_by_owner: true,
      own_day_flip_at: '2026-12-03T23:13:10Z',
    };
    const feed = await feedService(buildState({ tickAccounts: tick })).overview(
      'tenant-1',
      'user-1',
    );
    const main = feed.wallets.find((w) => w.wallet === 'MAIN')!;
    expect(main.verdict.status).toBe('owner_pause');
    expect(main.verdict.park_until).toBeNull();
  });

  it('line empty: halt + reason_class line_empty, reason text verbatim', async () => {
    const tick = healthyTickAccounts();
    const entry = tick['zai-max'] as { decision: Record<string, unknown> };
    entry.decision = {
      ...entry.decision,
      allow: false,
      reasons: ['Day line empty: nothing left today'],
    };
    const feed = await feedService(buildState({ tickAccounts: tick })).overview(
      'tenant-1',
      'user-1',
    );
    const main = feed.wallets.find((w) => w.wallet === 'MAIN')!;
    expect(main.verdict.status).toBe('halt');
    expect(main.verdict.reason_class).toBe('line_empty');
    expect(main.verdict.reason).toContain('Day line empty');
  });

  it('window empty: halt + reason_class window_empty', async () => {
    const tick = healthyTickAccounts();
    const entry = tick['zai-max'] as { decision: Record<string, unknown> };
    entry.decision = {
      ...entry.decision,
      allow: false,
      reasons: ['5h provider window empty — no window binds'],
    };
    const feed = await feedService(buildState({ tickAccounts: tick })).overview(
      'tenant-1',
      'user-1',
    );
    const main = feed.wallets.find((w) => w.wallet === 'MAIN')!;
    expect(main.verdict.status).toBe('halt');
    expect(main.verdict.reason_class).toBe('window_empty');
  });

  it('both dry: routing carries BOTH_DRY verbatim from ret844', async () => {
    const feed = await feedService(
      buildState({
        walletState: {
          state: 'BOTH_DRY',
          last_flip_at: '2026-12-03T09:00:00Z',
          flips_today: 9,
          both_dry_pinged_at: '2026-12-03T09:00:05Z',
        },
      }),
    ).overview('tenant-1', 'user-1');
    expect(feed.routing.wallet_state.state).toBe('BOTH_DRY');
    expect(feed.routing.wallet_state.flips_today).toBe(9);
  });

  it('stale clocks: reading still shown (never a placeholder), stale flags set everywhere', async () => {
    const feed = await feedService(buildState({ clocksAgeSeconds: 5400 })).overview(
      'tenant-1',
      'user-1',
    );
    const main = feed.wallets.find((w) => w.wallet === 'MAIN')!;
    expect(main.five_h.pct_left).not.toBeNull(); // last reading kept, marked stale
    expect(main.five_h.stale).toBe(true);
    expect(feed.meta.sources.provider_clocks.stale).toBe(true);
    expect(feed.meta.sources.provider_clocks.available).toBe(true);
  });

  it('dark tick: verdict falls back to the ration decision and SAYS which source is gone', async () => {
    const feed = await feedService(buildState({ tickMissing: true })).overview(
      'tenant-1',
      'user-1',
    );
    const main = feed.wallets.find((w) => w.wallet === 'MAIN')!;
    expect(main.verdict.allow).toBe(true); // from the ration decision — never a placeholder
    expect(feed.meta.sources.enforce_tick.available).toBe(false);
    expect(feed.meta.sources.enforce_tick.unavailable_reason).toBeTruthy();
    expect(main.attempted_week_pct_gateway.pct).toBeNull(); // honest null: source gone
  });

  it('reserve unlock action: available=false — never advertises a path that cannot unlock', async () => {
    const feed = await feedService(buildState()).overview('tenant-1', 'user-1');
    const main = feed.wallets.find((w) => w.wallet === 'MAIN')!;
    expect(main.actions.unlock_reserve_today.available).toBe(false);
    expect(main.actions.unlock_reserve_today.method).toBeNull();
    expect(main.actions.unlock_reserve_today.endpoint_template).toBeNull();
    expect(main.actions.unlock_reserve_today.note).toBeTruthy();
    // The endpoint that DOES exist is named, with its real accepted actions.
    expect(main.actions.owner_intent.endpoint_template).toBe('/api/v1/wallets/{wallet_id}/intent');
    expect(main.actions.owner_intent.accepted_actions).toEqual(['pause', 'resume']);
  });

  it('missing clocks file: per-file degradation, no 500, truthful unavailable_reason', async () => {
    const feed = await feedService(buildState({ clocksMissing: true })).overview(
      'tenant-1',
      'user-1',
    );
    const main = feed.wallets.find((w) => w.wallet === 'MAIN')!;
    expect(main.five_h.pct_left).toBeNull();
    expect(main.five_h.unavailable_reason).toBeTruthy();
    expect(main.week.pct_left).toBeNull();
    expect(main.week.unavailable_reason).toBeTruthy();
    expect(feed.meta.sources.provider_clocks.available).toBe(false);
    expect(main.day.left_today_pct).not.toBeNull(); // ration-side KPIs unaffected
  });
});
