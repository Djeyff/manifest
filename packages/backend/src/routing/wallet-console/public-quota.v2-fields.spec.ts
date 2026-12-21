import { PublicQuotaService } from './public-quota.service';
import { writeFileSync, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ZaiQuotaSnapshot } from '../zai-quota/zai-quota-monitor';

/**
 * RET-1008-A receipts: the ALIBABA row in `wallets_v2` next to MAIN and MM,
 * the day trio on every card, and the readings-only honesty rule — a stale
 * or missing reading is a READING LOSS: NULL numbers + state `reading lost`,
 * never 0, never a last-known value presented as live. The v1 `wallets` map
 * stays byte-compatible (the app parser is strict).
 */

const NOW = new Date('2026-11-23T10:30:00.000Z');
const NOW_EPOCH = Math.floor(NOW.getTime() / 1000);

/** The exact legacy v1 row field set — the byte-compatibility contract. */
const V1_ROW_KEYS = [
  'name',
  'display_name',
  'source',
  'parked',
  'halted',
  'used_today_pct',
  'allowed_today_pct',
  'weekly_pct_left',
  'weekly_reset_at',
  'five_h_pct_left',
  'five_h_reset_at',
  'weekly_spent_pct',
  'day_number',
  'day_index',
  'day_start_utc',
  'week_reset_at',
  'ration_model',
  'pace',
  'pace_pct_per_h',
  'projected_end_pct',
  'working_hours_left',
  'projection',
  'formula',
  'stale',
  'polled_at',
  'published',
  'note',
  'color',
];

/** The full v2 card field set (legacy card fields + the RET-1008-A fields). */
const V2_CARD_KEYS = [
  'name',
  'plan_name',
  'source',
  'used_today_pct',
  'allowed_today_pct',
  'base_pct',
  'reserve_today_pct',
  'rollover_pct',
  'day_resets_at',
  'five_h_used_pct',
  'five_h_resets_at',
  'five_h_rule',
  'weekly_used_pct',
  'weekly_pct_left',
  'weekly_resets_at',
  'pace',
  'parked',
  'stale',
  'polled_at',
  'limit_exposed',
  'counter',
  'note',
  'display_name',
  'color',
  'published',
  'left_overall_pct',
  'left_overall',
  'today_allocation',
  'today_used',
  'today_left',
  'left_today',
  'left_today_pct',
  'allocation_unit',
  'reserve_locked',
  'reserve_unlockable',
  'state',
  'state_code',
  'unlocks_at',
  'last_reading_at',
  'error',
];

let rationDir: string;
let lastKnownPath: string;

/**
 * The governor file as it is published live (owner-v3 shape), plus the
 * governor's own `alibaba` account (ret934 plan-day shape).
 */
function writeGovernorFile(overrides?: {
  zaiMaxDecision?: Record<string, unknown>;
  minimaxDecision?: Record<string, unknown>;
  alibabaDecision?: Record<string, unknown>;
  openaiDecision?: Record<string, unknown>;
  noAlibaba?: boolean;
}): string {
  const dayEpoch = NOW_EPOCH - 4 * 3600; // the ration day started 4h ago
  const accounts: Record<string, unknown> = {
    'zai-max': {
      acct_keys: ['RCR', 'CCR'],
      spent_week_pct: 3.7768,
      spent_today_pct: 4.7214,
      decision: {
        account: 'zai-max',
        allow: true,
        halt: false,
        usable_pct: 14.285714,
        spent_today_pct: 4.7214,
        base_pct: 10,
        reserve_pct: 4.285714,
        rollover_pool_pct: 4.285714,
        floor_pct: 4,
        weekly_headroom_pct: 73,
        five_h_headroom_pct: 18.4,
        day_number: 2,
        day_index: 1,
        ration_model: 'owner-v3',
        anchor: { anchor_epoch: NOW_EPOCH + 4 * 86400, source: 'codexbar-port', stale: false },
        ...(overrides?.zaiMaxDecision ?? {}),
      },
    },
    'zai-pro': {
      acct_keys: ['RCR Backup', 'CCR Backup'],
      spent_week_pct: 1.3676,
      spent_today_pct: 8.072994,
      decision: {
        account: 'zai-pro',
        allow: true,
        halt: false,
        usable_pct: 10,
        spent_today_pct: 8.072994,
        base_pct: 10,
        reserve_pct: 0,
        rollover_pool_pct: 0,
        floor_pct: 4,
        weekly_headroom_pct: 6,
        five_h_headroom_pct: 19.2,
        day_number: 5,
        day_index: 4,
        ration_model: 'owner-v3',
        anchor: { anchor_epoch: NOW_EPOCH + 86400, source: 'codexbar-port', stale: false },
      },
    },
    minimax: {
      acct_keys: ['RCR MM', 'CCR MM'],
      spent_week_pct: 7.7486,
      spent_today_pct: 17.837839,
      decision: {
        account: 'minimax',
        allow: false,
        halt: true,
        usable_pct: 17.837839,
        spent_today_pct: 17.837839,
        base_pct: 10,
        reserve_pct: 0,
        rollover_pool_pct: 0,
        floor_pct: 0,
        weekly_headroom_pct: 88,
        five_h_headroom_pct: null,
        day_number: 1,
        day_index: 0,
        ration_model: 'owner-v3',
        anchor: { anchor_epoch: NOW_EPOCH + 2 * 86400, source: 'provider-own', stale: false },
        ...(overrides?.minimaxDecision ?? {}),
      },
    },
  };
  if (!overrides?.noAlibaba) {
    accounts.alibaba = {
      acct_keys: [],
      spent_week_pct: null,
      spent_today_pct: null,
      decision: {
        account: 'alibaba',
        allow: true,
        halt: false,
        ration_model: 'ret934-plan-day-cap',
        own_day_flip_at: '2026-11-24T14:00:00Z',
        spent_today_credits: 708.61,
        ...(overrides?.alibabaDecision ?? {}),
      },
    };
  }
  if (overrides?.openaiDecision) {
    accounts.openai = {
      acct_keys: ['OpenAI'],
      spent_week_pct: null,
      spent_today_pct: null,
      decision: {
        account: 'openai',
        allow: true,
        halt: false,
        ration_model: 'owner-v4.2-openai',
        ...overrides.openaiDecision,
      },
    };
  }
  const state = {
    generated_at: '2026-11-23T10:29:00Z',
    source: 'ret670-enforce-tick',
    rollover: { enabled: true, day_epoch: dayEpoch },
    last_status: {
      at: '2026-11-23T10:29:00Z',
      week_start: dayEpoch - 86400,
      day_start_utc: '10:05',
      accounts,
    },
  };
  const path = join(rationDir, 'ret670-ration.json');
  writeFileSync(path, JSON.stringify(state));
  return path;
}

/**
 * The ONE Alibaba credits meter file (ret936 reader output). Defaults are a
 * FRESH read taken 60s before NOW.
 */
function writeMeterFile(overrides?: Record<string, unknown>): string {
  const state = {
    label: 'ALIBABA',
    source: 'console',
    pct_left: 61.5,
    credits_left: 61500,
    credits_total: 100000,
    used_today: 708.61,
    reset_at: '2026-11-25T00:00:00Z',
    stale: false,
    read_at: '2026-11-23T10:29:00.000Z',
    error: null,
    ...(overrides ?? {}),
  };
  const path = join(rationDir, 'ret936-alibaba-credits.json');
  writeFileSync(path, JSON.stringify(state));
  return path;
}

function snapshot(labels: Record<string, number>, polledAt: string | null): ZaiQuotaSnapshot {
  const built: ZaiQuotaSnapshot['labels'] = {};
  for (const [label, weekly] of Object.entries(labels)) {
    built[label] = {
      label,
      provider: 'zai',
      five_h_pct_left: 99,
      weekly_pct_left: weekly,
      five_h_reset_at: null,
      weekly_reset_at: null,
      plan_level: 'max',
      subscription_status: 'active',
      seen_at: polledAt,
      polled_at: polledAt,
      source: label.includes('MM') ? 'minimax-token-plan' : 'zai-coding-plan',
      error: null,
    } as ZaiQuotaSnapshot['labels'][string];
  }
  return { labels: built, polled_at: polledAt, polls: 1, poll_errors: 0 };
}

/** The live DB rows: display names, and NO wallet_settings row for w-mm. */
function makeRepos() {
  const wallets = [
    { id: 'w-main-zai', name: 'MAIN (Z.AI Max)' },
    { id: 'w-mm', name: 'MM (MiniMax)' },
    { id: 'w-backup', name: 'BACKUP (Z.AI Pro)' },
  ];
  const members = [
    { wallet_id: 'w-main-zai', tenant_provider_id: 'k-rcr', tenant_id: 't1' },
    { wallet_id: 'w-main-zai', tenant_provider_id: 'k-ccr', tenant_id: 't1' },
    { wallet_id: 'w-mm', tenant_provider_id: 'k-rcr-mm', tenant_id: 't1' },
    { wallet_id: 'w-mm', tenant_provider_id: 'k-ccr-mm', tenant_id: 't1' },
    { wallet_id: 'w-backup', tenant_provider_id: 'k-rcr-bkp', tenant_id: 't1' },
  ];
  const keys = [
    { id: 'k-rcr', label: 'RCR', provider: 'zai-coding-plan' },
    { id: 'k-ccr', label: 'CCR', provider: 'zai-coding-plan' },
    { id: 'k-rcr-mm', label: 'RCR MM', provider: 'minimax' },
    { id: 'k-ccr-mm', label: 'CCR MM', provider: 'minimax' },
    { id: 'k-rcr-bkp', label: 'RCR Backup', provider: 'zai-coding-plan' },
  ];
  return {
    walletRepo: {
      find: jest.fn(async () => wallets.map((w) => ({ ...w, tenant_id: 't1', color: 'indigo' }))),
    },
    memberRepo: { find: jest.fn(async () => members) },
    providerRepo: { find: jest.fn(async () => keys) },
    settingsRepo: {
      findOne: jest.fn(async ({ where }: { where: { wallet_id: string } }) => {
        // Only MAIN and BACKUP have a wallet_settings row — MM has none.
        if (where.wallet_id === 'w-mm') return null;
        return { wallet_id: where.wallet_id, parked: false, priority: 100 };
      }),
    },
  };
}

function makeService(quota: unknown, repos: ReturnType<typeof makeRepos>) {
  return new PublicQuotaService(
    quota as never,
    repos.walletRepo as never,
    repos.memberRepo as never,
    repos.providerRepo as never,
    repos.settingsRepo as never,
  );
}

function makeQuota(snap: ZaiQuotaSnapshot) {
  return {
    tick: jest.fn(async () => undefined),
    snapshot: jest.fn(() => snap),
  };
}

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(NOW.getTime());
  rationDir = mkdtempSync(join(tmpdir(), 'ret1008-v2fields-'));
  writeGovernorFile();
  lastKnownPath = join(rationDir, 'last-known.json');
  process.env.MANIFEST_RET670_RATION_FILE = join(rationDir, 'ret670-ration.json');
  process.env.MANIFEST_PUBLIC_QUOTA_FILE = lastKnownPath;
  process.env.MANIFEST_ALIBABA_CREDITS_FILE = writeMeterFile();
});

afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.MANIFEST_RET670_RATION_FILE;
  delete process.env.MANIFEST_PUBLIC_QUOTA_FILE;
  delete process.env.MANIFEST_ALIBABA_CREDITS_FILE;
});

function freshFeed() {
  const repos = makeRepos();
  const service = makeService(
    makeQuota(
      snapshot(
        { RCR: 72, CCR: 72, 'RCR MM': 87, 'CCR MM': 87, 'RCR Backup': 5 },
        NOW.toISOString(),
      ),
    ),
    repos,
  );
  return service.feed();
}

describe('public quota RET-1008-A (ALIBABA card + day trio, readings only)', () => {
  it('v1 wallets map stays byte-compatible: same three wallets, legacy field set only', async () => {
    const feed = await freshFeed();
    expect(Object.keys(feed.wallets)).toEqual(['MAIN', 'MM', 'BACKUP']);
    for (const row of Object.values(feed.wallets)) {
      expect(Object.keys(row).sort()).toEqual([...V1_ROW_KEYS].sort());
    }
    // The values the feed served before this card are unchanged.
    expect(feed.wallets.MAIN.weekly_pct_left).toBe(72);
    expect(feed.wallets.MAIN.used_today_pct).toBe(4.7214);
    expect(feed.wallets['MM'].weekly_pct_left).toBe(87);
    expect(feed.wallets.BACKUP.weekly_pct_left).toBe(5);
  });

  it('wallets_v2 carries OPENAI first and ALIBABA between MAIN and MM; every card carries the full field set', async () => {
    const feed = await freshFeed();
    expect(feed.wallets_v2.map((card) => card.name)).toEqual([
      'OPENAI',
      'MAIN',
      'ALIBABA',
      'MM',
      'BACKUP',
      'GEMINI',
    ]);
    for (const card of feed.wallets_v2) {
      expect(Object.keys(card).sort()).toEqual([...V2_CARD_KEYS].sort());
    }
    const byName = Object.fromEntries(feed.wallets_v2.map((c) => [c.name, c]));
    expect(byName.MAIN.display_name).toBe('MAIN (Z.AI Max)');
    expect(byName.ALIBABA.display_name).toBe('ALIBABA (Qwen Personal Pro)');
    expect(byName.ALIBABA.plan_name).toBe('Alibaba Model Studio (Qwen)');
    expect(byName['MM'].display_name).toBe('MM (MiniMax)');
    // GEMINI has no provider percentage: fields null, OUR counter served.
    expect(byName.GEMINI.state_code).toBe('no_data');
    expect(byName.GEMINI.left_today).toBeNull();
    expect(byName.GEMINI.limit_exposed).toBe(false);
  });

  it('stale meter => ALIBABA is a reading loss: stale, console_session_expired, NULL lefts; other cards unaffected', async () => {
    // The live failure: meter stale since the 17:36Z read, console session
    // expired. 35 minutes old AND flagged stale by the reader.
    process.env.MANIFEST_ALIBABA_CREDITS_FILE = writeMeterFile({
      stale: true,
      error: 'console_session_expired',
      read_at: '2026-11-23T09:55:00.000Z',
      pct_left: 98.3268,
      credits_left: 98326.8,
    });
    writeGovernorFile({ alibabaDecision: { allow: false, halt: true } });
    const feed = await freshFeed();
    const card = feed.wallets_v2.find((c) => c.name === 'ALIBABA')!;
    expect(card.stale).toBe(true);
    expect(card.error).toBe('console_session_expired');
    expect(card.left_overall_pct).toBeNull();
    expect(card.left_overall).toBeNull();
    expect(card.today_allocation).toBeNull();
    expect(card.today_used).toBeNull();
    expect(card.today_left).toBeNull();
    expect(card.left_today).toBeNull();
    expect(card.left_today_pct).toBeNull();
    expect(card.state).toBe('reading lost');
    expect(card.state_code).toBe('halted'); // the governor parked the wallet
    expect(card.published).toBe(false);
    // Provenance survives: WHEN the last read happened + the wallet clock.
    expect(card.last_reading_at).toBe('2026-11-23T09:55:00.000Z');
    expect(card.unlocks_at).toBe('2026-11-24T14:00:00Z');
    // The other cards are untouched by the ALIBABA meter.
    const main = feed.wallets_v2.find((c) => c.name === 'MAIN')!;
    expect(main.state).toBe('running');
    expect(main.error).toBeNull();
    expect(main.left_overall_pct).toBe(72);
    expect(main.today_left).not.toBeNull();
    expect(main.stale).toBe(false);
  });

  it('fresh meter + governor day cap => ALIBABA carries readings with their read time', async () => {
    writeGovernorFile({ alibabaDecision: { day_cap_console_credits: 6405 } });
    const feed = await freshFeed();
    const card = feed.wallets_v2.find((c) => c.name === 'ALIBABA')!;
    expect(card.stale).toBe(false);
    expect(card.error).toBeNull();
    expect(card.left_overall_pct).toBe(61.5);
    expect(card.left_overall).toBe(61.5);
    expect(card.today_allocation).toBe(6405);
    expect(card.today_used).toBe(708.61);
    expect(card.today_left).toBe(5696.39);
    expect(card.left_today).toBe(5696.39);
    expect(card.left_today_pct).toBe(88.94); // 5696.39 / 6405 * 100
    expect(card.allocation_unit).toBe('credits');
    expect(card.state).toBe('running');
    expect(card.state_code).toBe('running');
    expect(card.published).toBe(true);
    expect(card.last_reading_at).toBe('2026-11-23T10:29:00.000Z');
    expect(card.unlocks_at).toBe('2026-11-24T14:00:00Z');
    expect(card.weekly_pct_left).toBe(61.5); // the monthly pool on the weekly gauge
    expect(card.weekly_used_pct).toBe(38.5);
  });

  it('missing meter file => ALIBABA reading lost with credits_file_missing', async () => {
    process.env.MANIFEST_ALIBABA_CREDITS_FILE = join(rationDir, 'no-such-meter.json');
    const feed = await freshFeed();
    const card = feed.wallets_v2.find((c) => c.name === 'ALIBABA')!;
    expect(card.stale).toBe(true);
    expect(card.error).toBe('credits_file_missing');
    expect(card.left_overall_pct).toBeNull();
    expect(card.left_today).toBeNull();
    expect(card.left_today_pct).toBeNull();
    expect(card.state).toBe('reading lost');
    expect(card.last_reading_at).toBeNull();
  });

  it('day trio: today_left is the ONE subtraction, left_today_pct the owner bar (100 = untouched)', async () => {
    writeGovernorFile({ zaiMaxDecision: { own_day_flip_at: '2026-11-24T10:05:00Z' } });
    const feed = await freshFeed();
    const byName = Object.fromEntries(feed.wallets_v2.map((c) => [c.name, c]));
    const main = byName.MAIN;
    const mm = byName['MM'];
    const backup = byName.BACKUP;
    for (const card of [main, mm, backup]) {
      expect(card.allocation_unit).toBe('percent');
      expect(card.today_left).toBeCloseTo(card.today_allocation! - card.today_used!, 6);
      expect(card.left_today_pct).toBe(
        Math.round((card.today_left! / card.today_allocation!) * 100 * 100) / 100,
      );
      expect(card.left_overall).toBe(card.left_overall_pct);
    }
    // MAIN: 14.285714 allocated, 4.7214 used -> 66.95% of the day bar left.
    expect(main.today_allocation).toBe(14.285714);
    expect(main.today_used).toBe(4.7214);
    expect(main.left_today_pct).toBe(66.95);
    expect(main.unlocks_at).toBe('2026-11-24T10:05:00Z');
    // MM is halted by the governor but its READINGS are fresh: numbers stay,
    // the halt is a routing state, not a reading loss.
    expect(mm.state).toBe('halted');
    expect(mm.today_used).toBe(17.837839);
    expect(mm.left_today_pct).toBeLessThan(0); // over the line — honest negative
    expect(backup.left_today_pct).toBeGreaterThan(0);
  });

  it('governor reserve pair flows into reserve_locked / reserve_unlockable', async () => {
    writeGovernorFile({
      minimaxDecision: { reserve_locked_total_pct: 1.25, reserve_unlocked_pct: 0.5 },
    });
    const feed = await freshFeed();
    const byName = Object.fromEntries(feed.wallets_v2.map((c) => [c.name, c]));
    // MM: the governor's own published pair, verbatim.
    expect(byName['MM'].reserve_locked).toBe(1.25);
    expect(byName['MM'].reserve_unlockable).toBe(0.5);
    expect(byName['MM'].reserve_today_pct).toBe(0.5);
    // MAIN: the owner-v3 shape publishes no locked/chained fields — the
    // locked stays null and the unlockable falls back to the formula strip.
    expect(byName.MAIN.reserve_locked).toBeNull();
    expect(byName.MAIN.reserve_unlockable).toBe(4.285714);
    // ALIBABA derives 3.33%/day allowance with NO reserve (unused rolls over).
    expect(byName.ALIBABA.base_pct).toBe(3.33);
    expect(byName.ALIBABA.reserve_locked).toBe(0);
    expect(byName.ALIBABA.reserve_unlockable).toBe(0);
    expect(byName.ALIBABA.left_today_pct).toBeGreaterThan(0);
  });

  it('RET-1119-B: prefers v42_provider_truth.reserve_unlocked_pct (0.0) over spendable - room headroom', async () => {
    writeGovernorFile({
      zaiMaxDecision: {
        // Exact D-2026-12-09-03 pod shape: top-level reserve_unlocked_pct absent,
        // marathon lifts v42_spendable_today_pct (18.73) above v42_room_pct (9.13),
        // while v42_provider_truth.reserve_unlocked_pct is explicitly 0.0.
        reserve_pct: null,
        v42_spendable_today_pct: 18.73,
        v42_room_pct: 9.13,
        v42_provider_truth: { reserve_unlocked_pct: 0.0, room_pct: 9.13 },
      },
    });
    const feed = await freshFeed();
    const main = feed.wallets_v2.find((c) => c.name === 'MAIN')!;
    // Must NOT show 9.6 (18.73 - 9.13 window headroom) under reserve_today_pct.
    expect(main.reserve_today_pct).toBe(0);
    expect(main.reserve_unlockable).toBe(0);
  });

  it('RET-1119-B: marathon mode without explicit reserve_unlocked_pct does not mislabel spendable - room as reserve', async () => {
    writeGovernorFile({
      zaiMaxDecision: {
        reserve_pct: null,
        v42_spendable_today_pct: 18.73,
        v42_room_pct: 9.13,
        ration_model: 'ret1031-burn-marathon',
      },
    });
    const feed = await freshFeed();
    const main = feed.wallets_v2.find((c) => c.name === 'MAIN')!;
    expect(main.reserve_today_pct).toBe(0);
    expect(main.reserve_unlockable).toBe(0);
  });

  it('stale provider reading => MAIN card is a reading loss too: NULL numbers, never last-known as live', async () => {
    const repos = makeRepos();
    const service = makeService(
      makeQuota(snapshot({ RCR: 72, CCR: 72, 'RCR MM': 87, 'CCR MM': 87, 'RCR Backup': 5 }, null)),
      repos,
    );
    const feed = await service.feed();
    const main = feed.wallets_v2.find((c) => c.name === 'MAIN')!;
    expect(main.stale).toBe(true);
    expect(main.error).toBe('stale_reading');
    expect(main.left_overall_pct).toBeNull();
    expect(main.left_overall).toBeNull();
    expect(main.today_allocation).toBeNull();
    expect(main.today_used).toBeNull();
    expect(main.today_left).toBeNull();
    expect(main.left_today).toBeNull();
    expect(main.left_today_pct).toBeNull();
    expect(main.state).toBe('reading lost');
    expect(main.state_code).toBe('running'); // routing is fine; the READING is lost
    // v1 keeps its own contract in the same feed (last-known semantics there
    // are unchanged) — the new honesty rule lives on the v2 card only.
    expect(Object.keys(feed.wallets.MAIN).sort()).toEqual([...V1_ROW_KEYS].sort());
  });

  it('publishes OPENAI (Codex Pro 100) first with Owner-v4.2 chained weekly/daily math (locked by default, unlocked via env)', async () => {
    const snap = snapshot(
      { RCR: 72, CCR: 72, 'RCR MM': 87, 'CCR MM': 87, 'RCR Backup': 5 },
      NOW.toISOString(),
    );
    snap.labels['OpenAI'] = {
      label: 'OpenAI',
      source: 'openai-wham-usage',
      five_h_pct_left: 100,
      five_h_reset_at: null,
      weekly_pct_left: 90,
      // 6d 11h after NOW (2026-11-23T10:30Z) => futureDays = 6 => Day 1 of 7
      weekly_reset_at: '2026-11-29T21:43:25Z',
      plan_level: 'prolite',
      subscription_status: 'active',
      seen_at: NOW.toISOString(),
      polled_at: NOW.toISOString(),
      error: null,
    };
    // Default: reserve LOCKED (10.0% base + 4.29% locked reserve = 14.29%/day).
    const feedLocked = await makeService(makeQuota(snap), makeRepos()).feed();
    const codexLocked = feedLocked.wallets_v2[0];
    expect(codexLocked.name).toBe('OPENAI');
    expect(codexLocked.display_name).toBe('CODEX (OpenAI Pro 100)');
    expect(codexLocked.color).toBe('teal');
    expect(codexLocked.published).toBe(true);
    expect(codexLocked.stale).toBe(false);
    expect(codexLocked.weekly_pct_left).toBe(90);
    expect(codexLocked.five_h_used_pct).toBe(0);
    expect(codexLocked.base_pct).toBe(10);
    expect(codexLocked.today_allocation).toBe(10);
    expect(codexLocked.today_used).toBe(10);
    expect(codexLocked.today_left).toBe(0);
    expect(codexLocked.reserve_locked).toBe(4.29);
    expect(codexLocked.reserve_unlockable).toBe(0);
    expect(codexLocked.left_today_pct).toBe(0);

    // Explicitly unlocked for today: 14.29% total allowance, 4.29% left (30% of today).
    process.env.OPENAI_RESERVE_UNLOCKED = '1';
    try {
      const feedUnlocked = await makeService(makeQuota(snap), makeRepos()).feed();
      const codex = feedUnlocked.wallets_v2[0];
      expect(codex.base_pct).toBe(10);
      expect(codex.today_allocation).toBe(14.29);
      expect(codex.today_used).toBe(10);
      expect(codex.today_left).toBe(4.29);
      expect(codex.reserve_unlockable).toBe(4.29);
      expect(codex.reserve_locked).toBe(0);
      expect(codex.left_today_pct).toBeCloseTo(30.02, 1);
      expect(codex.state_code).toBe('running');
    } finally {
      delete process.env.OPENAI_RESERVE_UNLOCKED;
    }
  });

  it('ALIBABA Day 10 of 30 chained math: 20d 23h left => 66.67% floor, 3.33%/day no reserve, chains prior underspend', async () => {
    // 20d 23h after NOW (2026-11-23T10:30:00Z) => 2026-12-14T09:30:00Z => futureDays = 20 (Day 10 of 30).
    // Monthly left = 69.53%, used_today = 12232 / 200000 = 6.12% => day_start_left = 75.65%.
    // Floor = 20 * 3.3333% = 66.67% (no reserve!).
    // Today allocation = 75.65 - 66.67 = 8.98% (3.33% base + 5.65% rollover); today left = 8.98 - 6.12 = 2.86% (31.85% left!).
    process.env.MANIFEST_ALIBABA_CREDITS_FILE = writeMeterFile({
      stale: false,
      error: null,
      read_at: '2026-11-23T10:29:00.000Z',
      reset_at: '2026-12-14T09:30:00.000Z',
      credits_total: 200000,
      credits_left: 139060,
      pct_left: 69.53,
      used_today: 12232,
    });
    const feed = await freshFeed();
    const ali = feed.wallets_v2.find((c) => c.name === 'ALIBABA')!;
    expect(ali.allocation_unit).toBe('percent');
    expect(ali.base_pct).toBe(3.33);
    expect(ali.reserve_locked).toBe(0);
    expect(ali.reserve_unlockable).toBe(0);
    expect(ali.today_allocation).toBeCloseTo(8.98, 1);
    expect(ali.today_used).toBeCloseTo(6.12, 1);
    expect(ali.today_left).toBeCloseTo(2.86, 1);
    expect(ali.left_today_pct).toBeCloseTo(31.85, 0);
    expect(ali.rollover_pct).toBeCloseTo(5.65, 1);
  });

  it('OPENAI Day 2+ chained rollover does not clamp weekly spend as single-day spend', async () => {
    const snap = snapshot(
      { RCR: 72, CCR: 72, 'RCR MM': 87, 'CCR MM': 87, 'RCR Backup': 5 },
      NOW.toISOString(),
    );
    // 5d 5h left => futureDays = 5 => Day 2 of 7.
    // floorWithReserve = 5 * 14.2857 = 71.43%; locked reserve = 4.29%; baseFloor = 75.71%.
    // weekly_pct_left = 85% (weekly_used = 15% > 14.2%!) => today_left MUST be 85 - 75.71 = 9.29% (> 0!).
    snap.labels['OpenAI'] = {
      label: 'OpenAI',
      source: 'openai-wham-usage',
      five_h_pct_left: null,
      five_h_reset_at: null,
      weekly_pct_left: 85,
      weekly_reset_at: '2026-11-28T15:30:00Z',
      plan_level: 'prolite',
      subscription_status: 'active',
      seen_at: NOW.toISOString(),
      polled_at: NOW.toISOString(),
      error: null,
    };
    const feed = await makeService(makeQuota(snap), makeRepos()).feed();
    const codex = feed.wallets_v2[0];
    expect(codex.today_left).toBeCloseTo(9.29, 1);
    expect(codex.reserve_locked).toBe(4.29);
    expect(codex.left_today_pct).toBeGreaterThan(0);
    expect(codex.state_code).toBe('running');
  });

  it('mirrors governor verbatim for ALIBABA & OPENAI and surfaces parked key state from tenant_providers', async () => {
    process.env.MANIFEST_ALIBABA_CREDITS_FILE = writeMeterFile({
      stale: false,
      error: null,
      read_at: '2026-11-23T10:29:00.000Z',
      reset_at: '2026-12-14T09:30:00.000Z',
      credits_total: 200000,
      credits_left: 134787,
      pct_left: 67.39,
      used_today: 16504,
    });
    process.env.MANIFEST_RET670_RATION_FILE = writeGovernorFile({
      alibabaDecision: {
        allow: true,
        v42_spendable_today_pct: 8.98,
        spent_today_pct_pool: 8.25,
        base_pct: 2.5,
        rollover_pool_pct: 5.65,
        reserve_locked_total_pct: 0,
        reserve_unlocked_pct: 0.83,
        v42_left_today_pct: 8.13,
        own_day_flip_at: '2026-11-24T14:00:00Z',
      },
      openaiDecision: {
        allow: true,
        v42_spendable_today_pct: 14.29,
        spent_today_pct: 10.0,
        remaining_today_pct: 4.29,
        v42_left_today_pct: 30.02,
        base_pct: 10.0,
        rollover_pool_pct: 0,
        reserve_locked_total_pct: 0,
        reserve_unlocked_pct: 4.29,
        own_day_flip_at: '2026-11-23T21:43:25Z',
      },
    });
    const snap = snapshot(
      { RCR: 72, CCR: 72, 'RCR MM': 87, 'CCR MM': 87, 'RCR Backup': 5 },
      NOW.toISOString(),
    );
    snap.labels['OpenAI'] = {
      label: 'OpenAI',
      source: 'openai-wham-usage',
      five_h_pct_left: 88,
      five_h_reset_at: '2026-11-23T14:00:00Z',
      weekly_pct_left: 90,
      weekly_reset_at: '2026-11-30T21:43:25Z',
      plan_level: 'prolite',
      subscription_status: 'active',
      seen_at: NOW.toISOString(),
      polled_at: NOW.toISOString(),
      error: null,
    };

    const repos = makeRepos();
    // Simulate Alibaba key parked in tenant_providers (is_active = false) while OpenAI is active.
    repos.providerRepo.find = jest.fn(async () => [
      { id: 'tp-ali', label: 'Alibaba', provider: 'alibaba', is_active: false },
      { id: 'tp-oai', label: 'OpenAI', provider: 'openai', is_active: true },
    ]) as never;

    const feed = await makeService(makeQuota(snap), repos).feed();
    const ali = feed.wallets_v2.find((c) => c.name === 'ALIBABA')!;
    const codex = feed.wallets_v2.find((c) => c.name === 'OPENAI')!;

    expect(ali.allocation_unit).toBe('percent');
    expect(ali.today_allocation).toBe(8.98);
    expect(ali.today_used).toBe(8.25);
    expect(ali.reserve_unlockable).toBe(0.83);
    expect(ali.reserve_locked).toBe(0);
    expect(ali.left_today_pct).toBe(8.13);
    expect(ali.parked).toBe(true);
    expect(ali.state_code).toBe('parked');

    expect(codex.today_allocation).toBe(14.29);
    expect(codex.today_used).toBe(10.0);
    expect(codex.today_left).toBe(4.29);
    expect(codex.reserve_unlockable).toBe(4.29);
    expect(codex.left_today_pct).toBe(30.02);
    expect(codex.parked).toBe(false);
    expect(codex.state_code).toBe('running');
  });

  it('anchors GEMINI weekly_resets_at to 2d 8h ahead (Day 5/7 at 2026-12-14T19:18Z) and rolls every 7d', async () => {
    writeFileSync(
      join(rationDir, 'antigravity-usage.json'),
      JSON.stringify({
        today: 120,
        five_h: 40,
        week: 1200,
        last_run_at: '2026-12-14T19:15:00.000Z',
      }),
    );
    const prevGeminiDir = process.env.MANIFEST_GEMINI_LEDGER_DIR;
    process.env.MANIFEST_GEMINI_LEDGER_DIR = rationDir;
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-14T19:18:00.000Z'));
    try {
      const feed = await freshFeed();
      const gem = feed.wallets_v2.find((c) => c.name === 'GEMINI')!;
      expect(gem.weekly_resets_at).toBe('2026-12-17T03:18:00.000Z');
      expect(gem.day_resets_at).toBe('2026-12-15T03:18:00.000Z');
      const remainingMs =
        Date.parse(gem.weekly_resets_at!) - Date.parse('2026-12-14T19:18:00.000Z');
      const futureDays = Math.floor(remainingMs / 86_400_000);
      expect(futureDays).toBe(2); // Day 5/7 (2d 8h left)
      expect(gem.base_pct).toBe(10);
      expect(gem.reserve_locked).toBe(4.29);
      expect(gem.rollover_pct).toBeGreaterThan(0);
      expect(gem.today_left).toBeGreaterThan(0);
    } finally {
      if (prevGeminiDir === undefined) delete process.env.MANIFEST_GEMINI_LEDGER_DIR;
      else process.env.MANIFEST_GEMINI_LEDGER_DIR = prevGeminiDir;
    }
  });

  it('GEMINI Day 5/7 (~40.87% weekly left, 14.49% used today) rolls over prior unused base+reserves instead of clamping to 0%', async () => {
    writeFileSync(
      join(rationDir, 'antigravity-usage.json'),
      JSON.stringify({
        today: 833,
        five_h: 395,
        week: 3400,
        last_run_at: '2026-12-21T16:24:09.000Z',
      }),
    );
    const prevGeminiDir = process.env.MANIFEST_GEMINI_LEDGER_DIR;
    const prevWeeklyTarget = process.env.GEMINI_WEEKLY_TARGET_TURNS;
    const prevDailyTarget = process.env.GEMINI_DAILY_TARGET_TURNS;
    process.env.MANIFEST_GEMINI_LEDGER_DIR = rationDir;
    process.env.GEMINI_WEEKLY_TARGET_TURNS = '5750';
    process.env.GEMINI_DAILY_TARGET_TURNS = '821';
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-21T16:45:00.000Z'));
    try {
      const feed = await freshFeed();
      const gem = feed.wallets_v2.find((c) => c.name === 'GEMINI')!;
      expect(gem.weekly_pct_left).toBe(40.87);
      expect(gem.base_pct).toBe(10);
      expect(gem.reserve_locked).toBe(4.29);
      expect(gem.reserve_unlockable).toBe(0);
      expect(gem.today_allocation).toBeCloseTo(22.5, 1);
      expect(gem.rollover_pct).toBeCloseTo(12.5, 1);
      expect(gem.today_used).toBe(14.49);
      expect(gem.today_left).toBeCloseTo(8.01, 1);
      expect(gem.left_today_pct).toBeCloseTo(35.6, 1);
    } finally {
      if (prevGeminiDir === undefined) delete process.env.MANIFEST_GEMINI_LEDGER_DIR;
      else process.env.MANIFEST_GEMINI_LEDGER_DIR = prevGeminiDir;
      if (prevWeeklyTarget === undefined) delete process.env.GEMINI_WEEKLY_TARGET_TURNS;
      else process.env.GEMINI_WEEKLY_TARGET_TURNS = prevWeeklyTarget;
      if (prevDailyTarget === undefined) delete process.env.GEMINI_DAILY_TARGET_TURNS;
      else process.env.GEMINI_DAILY_TARGET_TURNS = prevDailyTarget;
    }
  });
});
