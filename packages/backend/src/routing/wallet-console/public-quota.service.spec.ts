import {
  PublicQuotaService,
  computeWalletPaceGear,
  publicQuotaFilePath,
} from './public-quota.service';
import { writeFileSync, mkdtempSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ZaiQuotaSnapshot } from '../zai-quota/zai-quota-monitor';

/**
 * Receipts for the public quota surface (ret500-nodupe):
 *  1. the owner's day-2 arithmetic is served verbatim (10 + reserve + rollover
 *     = allowed today; 14.4 + 10 = 28.4 cumulative; floor 71.6),
 *  2. the stale drill: a dead provider poll still serves the feed with
 *     `stale: true` and last-known values — never a blank, never a 404,
 *  3. a parked wallet keeps its row with numbers (parked ≠ hidden).
 */

let rationDir: string;
let lastKnownPath: string;

/** Day-2 published governor state matching the owner's own arithmetic. */
function writeRationFile(): string {
  // NOW = 2026-11-22T14:00Z (epoch 1795356000). The ration day started 4h
  // ago at 10:00Z so the pace maths has a real elapsed window to burn in.
  const nowEpoch = 1795356000;
  const dayEpoch = nowEpoch - 4 * 3600; // 2026-11-22T10:00:00Z
  const weekStart = dayEpoch - 86400;
  const state = {
    updated_at: nowEpoch,
    day_start_utc: '10:00',
    week_start: weekStart,
    day_epoch: dayEpoch,
    rollover: { enabled: true, day_epoch: dayEpoch },
    enforce_tick: { at: '2026-11-22T13:55:00.000Z', source: 'test' },
    last_status: {
      week_start: weekStart,
      day_start_utc: '10:00',
      accounts: {
        'zai-max': {
          acct_keys: ['RCR', 'CCR'],
          denomination: 'credits',
          weekly_pool: 140000,
          spent_week_pct: 28.4,
          spent_today_pct: 14.4,
          decision: {
            account: 'zai-max',
            allow: true,
            halt: false,
            usable_pct: 14.4,
            spent_today_pct: 14.4,
            remaining_today_pct: 0,
            base_pct: 10.0,
            reserve_pct: 0.4,
            rollover_pool_pct: 4.0,
            floor_pct: 71.6,
            // The wallet's OWN day anchor (MAIN runs 23:13Z).
            day_unlocks_at_iso: '2026-11-23T23:13:10.000Z',
            day_anchor_iso: '2026-11-27T23:13:10.000Z',
          },
        },
        minimax: {
          acct_keys: ['RCR MM', 'CCR MM'],
          denomination: 'tokens',
          weekly_pool: 100000,
          spent_week_pct: 9.0,
          spent_today_pct: 5.1,
          decision: {
            account: 'minimax',
            allow: true,
            halt: false,
            usable_pct: 11.5,
            spent_today_pct: 5.1,
            base_pct: 10.0,
            reserve_pct: 0.5,
            rollover_pool_pct: 1.0,
            floor_pct: 91.0,
          },
        },
      },
    },
  };
  const path = join(rationDir, 'ret670-ration.json');
  writeFileSync(path, JSON.stringify(state));
  return path;
}

interface LabelOverride {
  weekly_pct_left?: number | null;
  five_h_pct_left?: number | null;
  seen_at?: string | null;
}

function snapshot(
  labels: Record<string, LabelOverride>,
  polledAt: string | null,
): ZaiQuotaSnapshot {
  const built: ZaiQuotaSnapshot['labels'] = {};
  for (const [label, o] of Object.entries(labels)) {
    built[label] = {
      label,
      provider: 'zai',
      five_h_pct_left: o.five_h_pct_left ?? 60,
      weekly_pct_left: o.weekly_pct_left ?? null,
      five_h_reset_at: null,
      weekly_reset_at: null,
      plan_level: 'max',
      subscription_status: 'active',
      seen_at: o.seen_at ?? polledAt,
      polled_at: o.seen_at ?? polledAt,
      source: label.includes('MM') ? 'minimax-token-plan' : 'zai-coding-plan',
      error: null,
    } as ZaiQuotaSnapshot['labels'][string];
  }
  return { labels: built, polled_at: polledAt, polls: 1, poll_errors: 0 };
}

const NOW = new Date('2026-11-22T14:00:00.000Z');

function makeRepos(opts?: { parked?: boolean; wallets?: Array<{ id: string; name: string }> }) {
  const wallets = opts?.wallets ?? [
    { id: 'w-main', name: 'MAIN' },
    { id: 'w-mm', name: 'MM' },
    { id: 'w-backup', name: 'BACKUP' },
  ];
  const members = [
    { wallet_id: 'w-main', tenant_provider_id: 'k-rcr', tenant_id: 't1' },
    { wallet_id: 'w-main', tenant_provider_id: 'k-ccr', tenant_id: 't1' },
    { wallet_id: 'w-mm', tenant_provider_id: 'k-mm1', tenant_id: 't1' },
    { wallet_id: 'w-backup', tenant_provider_id: 'k-bkp', tenant_id: 't1' },
  ];
  const keys = [
    { id: 'k-rcr', label: 'RCR', provider: 'zai' },
    { id: 'k-ccr', label: 'CCR', provider: 'zai' },
    { id: 'k-mm1', label: 'RCR MM', provider: 'minimax' },
    { id: 'k-bkp', label: 'RCR Backup', provider: 'zai' },
  ];
  return {
    walletRepo: {
      find: jest.fn(async () => wallets.map((w) => ({ ...w, tenant_id: 't1', color: 'indigo' }))),
    },
    memberRepo: { find: jest.fn(async () => members) },
    providerRepo: { find: jest.fn(async () => keys) },
    settingsRepo: {
      findOne: jest.fn(async ({ where }: { where: { wallet_id: string } }) => ({
        wallet_id: where.wallet_id,
        parked: opts?.parked === true && where.wallet_id === 'w-mm',
        priority: 100,
      })),
    },
  };
}

function makeQuota(snap: ZaiQuotaSnapshot, fail = false) {
  return {
    tick: jest.fn(async () => {
      if (fail) throw new Error('provider unreachable');
    }),
    snapshot: jest.fn(() => snap),
  };
}

function makeService(quota: unknown, repos: ReturnType<typeof makeRepos>) {
  const svc = new PublicQuotaService(
    quota as never,
    repos.walletRepo as never,
    repos.memberRepo as never,
    repos.providerRepo as never,
    repos.settingsRepo as never,
  );
  return svc;
}

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(NOW.getTime());
  rationDir = mkdtempSync(join(tmpdir(), 'ret500-spec-'));
  writeRationFile();
  lastKnownPath = join(rationDir, 'last-known.json');
  process.env.MANIFEST_RET670_RATION_FILE = join(rationDir, 'ret670-ration.json');
  process.env.MANIFEST_PUBLIC_QUOTA_FILE = lastKnownPath;
});

afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.MANIFEST_RET670_RATION_FILE;
  delete process.env.MANIFEST_PUBLIC_QUOTA_FILE;
});

describe('PublicQuotaService (ret500-nodupe)', () => {
  it('serves the owner day-2 arithmetic on MAIN: 10 + reserve + rollover = allowed, cumulative 28.4, floor 71.6', async () => {
    const repos = makeRepos();
    const quota = makeQuota(
      snapshot(
        {
          RCR: { weekly_pct_left: 71.6 },
          CCR: { weekly_pct_left: 75 },
          'RCR MM': { weekly_pct_left: 90 },
        },
        NOW.toISOString(),
      ),
    );
    const feed = await makeService(quota, repos).feed();

    const main = feed.wallets.MAIN;
    expect(main.formula.base_pct).toBe(10);
    expect(main.formula.reserve_pct).toBeCloseTo(0.4, 6);
    expect(main.formula.rollover_pool_pct).toBe(4);
    // allowed-today = base + reserve + rollover (the owner's own sum)
    expect(
      main.formula.base_pct! + main.formula.reserve_pct! + main.formula.rollover_pool_pct!,
    ).toBeCloseTo(main.allowed_today_pct!, 6);
    expect(main.used_today_pct).toBeCloseTo(14.4, 6);
    // cumulative 14.4 + 10 (yesterday) + 4 = 28.4 spent → 71.6 of the week left
    expect(main.weekly_spent_pct).toBeCloseTo(28.4, 6);
    expect(main.weekly_pct_left).toBeCloseTo(71.6, 6); // min across the wallet's own keys
    expect(main.source).toBe('zai-coding-plan');
    expect(main.parked).toBe(false);
    expect(main.stale).toBe(false);
    expect(main.stale).toBeDefined();
    // the JSON contract fields the owner's local app mirrors
    for (const field of [
      'weekly_pct_left',
      'used_today_pct',
      'allowed_today_pct',
      'pace',
      'parked',
      'stale',
      'polled_at',
      'source',
    ]) {
      expect(main).toHaveProperty(field);
    }
    expect(feed).toHaveProperty('tick_at');
  });

  it('stale drill: a dead provider poll serves last-known values with stale: true — never blanks', async () => {
    const repos = makeRepos();
    const fresh = makeQuota(
      snapshot(
        { RCR: { weekly_pct_left: 71.6 }, 'RCR MM': { weekly_pct_left: 90 } },
        NOW.toISOString(),
      ),
    );
    const first = await makeService(fresh, repos).feed();
    expect(first.wallets.MM.stale).toBe(false);
    expect(first.wallets.MM.used_today_pct).not.toBeNull();

    // Second feed: the provider poll now fails AND the labels are gone —
    // the exact MM-parked failure mode this card fixes. polled_at falls back
    // to the last snapshot stamp (stale) instead of blanking.
    const dead = makeQuota(snapshot({}, new Date(NOW.getTime() - 3_600_000).toISOString()), true);
    const second = await makeService(dead, makeRepos({ parked: true })).feed();
    expect(second.stale).toBe(true);
    for (const name of ['MAIN', 'MM', 'BACKUP'] as const) {
      expect(second.wallets[name]).toBeDefined();
    }
    expect(second.wallets.MAIN.stale).toBe(true);
    expect(second.wallets.MAIN.used_today_pct).not.toBeNull();
    expect(second.wallets.MAIN.polled_at).not.toBeNull();
    // park does not hide the row or blank the numbers
    expect(second.wallets.MM.parked).toBe(true);
  });

  it('parked wallet keeps its full row: parked badge true, numbers present, never hidden', async () => {
    const repos = makeRepos({ parked: true });
    const feed = await makeService(
      makeQuota(
        snapshot(
          { RCR: { weekly_pct_left: 71.6 }, 'RCR MM': { weekly_pct_left: 90 } },
          NOW.toISOString(),
        ),
      ),
      repos,
    ).feed();
    const mm = feed.wallets.MM;
    expect(mm.parked).toBe(true);
    expect(mm.used_today_pct).not.toBeNull();
    expect(mm.allowed_today_pct).not.toBeNull();
    expect(mm.weekly_pct_left).not.toBeNull();
    expect(mm.pace).not.toBeNull();
    expect(mm.source).toBe('minimax-token-plan');
    expect(mm.projection).not.toBeNull();
  });

  it('all three wallet rows always exist even with no DB rows at all', async () => {
    const repos = makeRepos({ wallets: [] });
    const feed = await makeService(makeQuota(snapshot({}, null), true), repos).feed();
    expect(Object.keys(feed.wallets).sort()).toEqual(['BACKUP', 'MAIN', 'MM']);
    expect(feed.stale).toBe(true);
    expect(feed.ration_available).toBe(true);
  });

  it('last-known file persists rows for a restart', async () => {
    const repos = makeRepos();
    await makeService(
      makeQuota(
        snapshot(
          { RCR: { weekly_pct_left: 71.6 }, 'RCR MM': { weekly_pct_left: 90 } },
          NOW.toISOString(),
        ),
      ),
      repos,
    ).feed();
    // the write chain is async fire-and-forget — poll briefly for the file
    for (let i = 0; i < 50 && !existsSync(lastKnownPath); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(existsSync(lastKnownPath)).toBe(true);
    const saved = JSON.parse(readFileSync(lastKnownPath, 'utf8'));
    expect(Object.keys(saved.wallets)).toEqual(expect.arrayContaining(['MAIN', 'MM']));
  });

  /**
   * RET-811-A — the v2 card feed.
   */
  describe('wallets_v2 (RET-811-A)', () => {
    it('serves the four wallet cards in the owner order with the day maths spelled out', async () => {
      process.env.MANIFEST_GEMINI_LEDGER_FILE = join(rationDir, 'no-such-ledger.csv');
      const repos = makeRepos();
      const feed = await makeService(
        makeQuota(
          snapshot(
            {
              RCR: { weekly_pct_left: 71.6 },
              CCR: { weekly_pct_left: 75 },
              'RCR MM': { weekly_pct_left: 90 },
            },
            NOW.toISOString(),
          ),
        ),
        repos,
      ).feed();

      // OPENAI leads #1; ALIBABA sits between MAIN and MM.
      expect(feed.wallets_v2.map((c) => c.name)).toEqual([
        'OPENAI',
        'MAIN',
        'ALIBABA',
        'MM',
        'BACKUP',
        'GEMINI',
      ]);
      const main = feed.wallets_v2.find((c) => c.name === 'MAIN')!;
      expect(main.plan_name).toBe('GLM Coding Max');
      expect(main.base_pct).toBe(10);
      expect(main.reserve_today_pct).toBeCloseTo(0.4, 6);
      expect(main.rollover_pct).toBe(4);
      expect(main.allowed_today_pct).toBeCloseTo(14.4, 6);
      expect(main.used_today_pct).toBeCloseTo(14.4, 6);
      // The wallet's OWN day anchor, not a feed-level clock.
      expect(main.day_resets_at).toBe('2026-11-23T23:13:10.000Z');
      // 5h window: used = 100 - headroom, with the rule stated in the feed.
      expect(main.five_h_used_pct).toBeCloseTo(40, 6);
      expect(main.five_h_rule).toContain('min-across-wallet-keys');
      expect(main.five_h_resets_at).not.toBeUndefined();
      // Weekly window: used + left = 100.
      expect(main.weekly_used_pct).toBeCloseTo(28.4, 6);
      expect(main.weekly_pct_left).toBeCloseTo(71.6, 6);
      expect(main.pace).not.toBeNull();
      expect(main.limit_exposed).toBe(true);
    });

    it('GEMINI never carries an invented percentage — it serves our counter or says so', async () => {
      process.env.MANIFEST_GEMINI_LEDGER_FILE = join(rationDir, 'no-such-ledger.csv');
      const feed = await makeService(makeQuota(snapshot({}, null), true), makeRepos()).feed();
      const gemini = feed.wallets_v2.find((c) => c.name === 'GEMINI');
      expect(gemini).toBeDefined();
      expect(gemini!.source).toBe('google-ai-pro');
      expect(gemini!.limit_exposed).toBe(false);
      expect(gemini!.used_today_pct).toBeNull();
      expect(gemini!.allowed_today_pct).toBeNull();
      expect(gemini!.weekly_used_pct).toBeNull();
      expect(gemini!.counter).toBeNull();
      expect(gemini!.stale).toBe(true);
      expect(gemini!.note).toContain('not mounted');
    });

    it('the v1 wallet map is untouched by the v2 cards', async () => {
      process.env.MANIFEST_GEMINI_LEDGER_FILE = join(rationDir, 'no-such-ledger.csv');
      const feed = await makeService(
        makeQuota(snapshot({ RCR: { weekly_pct_left: 71.6 } }, NOW.toISOString())),
        makeRepos(),
      ).feed();
      expect(Object.keys(feed.wallets).sort()).toEqual(['BACKUP', 'MAIN', 'MM']);
      // v1 keys still byte-compatible: same fields, same values.
      expect(feed.wallets.MAIN.allowed_today_pct).toBeCloseTo(14.4, 6);
      expect(feed.wallets.MAIN.formula.base_pct).toBe(10);
      expect(feed).toHaveProperty('tick_at');
    });
  });
  /**
   * RET-811-F1 (D1) — the LIVE governor shape.
   *
   * The live ration file publishes NO `reserve_pct` and a `rollover_pool_pct`
   * of 0; today's reserve lives in `reserve_unlocked_pct` and the chained
   * rollover in `rollover_seed_pct`. The v2 card must carry those governor
   * terms, and the identity must hold: base + reserve + rollover = usable.
   */
  describe('the LIVE governor shape (RET-811-F1 / D1)', () => {
    it('the v2 card carries the governor reserve + rollover terms', async () => {
      const nowEpoch = 1795356000;
      const dayEpoch = nowEpoch - 4 * 3600;
      const livePath = join(rationDir, 'live-ration.json');
      writeFileSync(
        livePath,
        JSON.stringify({
          updated_at: nowEpoch,
          day_start_utc: '10:00',
          week_start: dayEpoch - 86400,
          day_epoch: dayEpoch,
          rollover: { enabled: true, day_epoch: dayEpoch },
          enforce_tick: { at: '2026-11-22T13:55:00.000Z', source: 'test' },
          last_status: {
            week_start: dayEpoch - 86400,
            day_start_utc: '10:00',
            accounts: {
              'zai-max': {
                acct_keys: ['RCR', 'CCR'],
                denomination: 'credits',
                weekly_pool: 140000,
                spent_week_pct: 8.7673,
                spent_today_pct: 20.315745,
                decision: {
                  account: 'zai-max',
                  allow: true,
                  halt: false,
                  usable_pct: 24.887173,
                  spent_today_pct: 20.315745,
                  base_pct: 10.0,
                  // the LIVE shape: no reserve_pct, no rollover carry in pool
                  reserve_unlocked_pct: 4.285714,
                  reserve_locked_total_pct: 8.571429,
                  rollover_pool_pct: 0.0,
                  rollover_seed_pct: 10.601459,
                  floor_pct: null,
                  day_unlocks_at_iso: '2026-11-23T23:13:10.000Z',
                },
              },
            },
          },
        }),
      );
      process.env.MANIFEST_RET670_RATION_FILE = livePath;

      const feed = await makeService(
        makeQuota(
          snapshot(
            { RCR: { weekly_pct_left: 71.6 }, CCR: { weekly_pct_left: 75 } },
            NOW.toISOString(),
          ),
        ),
        makeRepos(),
      ).feed();

      const main = feed.wallets_v2!.find((c) => c.name === 'MAIN')!;
      expect(main.base_pct).toBe(10);
      // the governor's OWN published terms, not the v1 formula strip
      expect(main.reserve_today_pct).toBeCloseTo(4.285714, 5);
      expect(main.rollover_pct).toBeCloseTo(10.601459, 5);
      expect(main.allowed_today_pct).toBeCloseTo(24.887173, 5);
      // the identity holds on this shape: base + reserve + rollover = allowed
      expect(main.base_pct! + main.reserve_today_pct! + main.rollover_pct!).toBeCloseTo(
        main.allowed_today_pct!,
        4,
      );
      // the wallet's own day anchor still comes from the governor
      expect(main.day_resets_at).toBe('2026-11-23T23:13:10.000Z');
    });

    it('the terms are the governor own fields even when they do NOT sum to usable_pct', async () => {
      // The live identity is NOT stable: at 20:08Z usable_pct was 24.319
      // while base + reserve + rollover_seed was 24.717. The card must
      // still carry the governor own terms (never an invented reserve)
      // and the allowed line stays the governor own usable_pct.
      const nowEpoch = 1795356000;
      const dayEpoch = nowEpoch - 4 * 3600;
      const livePath = join(rationDir, 'live-ration-2.json');
      writeFileSync(
        livePath,
        JSON.stringify({
          updated_at: nowEpoch,
          day_start_utc: '10:00',
          week_start: dayEpoch - 86400,
          day_epoch: dayEpoch,
          rollover: { enabled: true, day_epoch: dayEpoch },
          enforce_tick: { at: '2026-11-22T13:55:00.000Z', source: 'test' },
          last_status: {
            week_start: dayEpoch - 86400,
            day_start_utc: '10:00',
            accounts: {
              'zai-max': {
                acct_keys: ['RCR', 'CCR'],
                denomination: 'credits',
                weekly_pool: 140000,
                spent_week_pct: 8.7673,
                spent_today_pct: 20.315745,
                decision: {
                  account: 'zai-max',
                  allow: true,
                  halt: false,
                  // usable_pct does NOT equal base + reserve + rollover here
                  usable_pct: 24.319,
                  spent_today_pct: 20.315745,
                  base_pct: 10.0,
                  reserve_unlocked_pct: 4.285714,
                  reserve_locked_total_pct: 8.571429,
                  rollover_pool_pct: 0.0,
                  rollover_seed_pct: 10.4313,
                  floor_pct: null,
                  day_unlocks_at_iso: '2026-11-23T23:13:10.000Z',
                },
              },
            },
          },
        }),
      );
      process.env.MANIFEST_RET670_RATION_FILE = livePath;

      const feed = await makeService(
        makeQuota(
          snapshot(
            { RCR: { weekly_pct_left: 71.6 }, CCR: { weekly_pct_left: 75 } },
            NOW.toISOString(),
          ),
          true,
        ),
        makeRepos(),
      ).feed();

      const main = feed.wallets_v2!.find((c) => c.name === 'MAIN')!;
      // the terms are the governor own published fields, unchanged
      expect(main.reserve_today_pct).toBeCloseTo(4.285714, 5);
      expect(main.rollover_pct).toBeCloseTo(10.4313, 5);
      // the allowed line is the governor own usable_pct, not a re-sum
      expect(main.allowed_today_pct).toBeCloseTo(24.319, 5);
      // the terms do NOT sum to the allowed line here
      expect(main.base_pct! + main.reserve_today_pct! + main.rollover_pct!).not.toBeCloseTo(
        main.allowed_today_pct!,
        2,
      );
    });
  });

  /**
   * RET-811-F2 — the POD ration shape (RET-670-V4.2 "room" model).
   *
   * The pod reads MANIFEST_RET670_RATION_FILE=/data/request-recordings/
   * ret670-ration.json — the gateway-side governor's OWN copy. It carries NO
   * day_unlocks_at_iso / reserve_unlocked_pct / rollover_seed_pct; it
   * publishes own_day_flip_at, the v42 spendable/room pair, and a top-level
   * rollover_pool_pct. The fixture is a byte copy of the node file at
   * 2026-11-29T23:36:03Z — the copy that made the rollout t_6e2ae4fb (run
   * 5405) probes red. v2 must read the POD copy too (architect decision B).
   */
  describe('the POD ration shape (RET-811-F2)', () => {
    const podPath = join(__dirname, '__fixtures__', 'ret670-ration-POD.json');

    function podFeed() {
      process.env.MANIFEST_GEMINI_LEDGER_FILE = join(rationDir, 'no-such-ledger.csv');
      process.env.MANIFEST_RET670_RATION_FILE = podPath;
      return makeService(
        makeQuota(
          snapshot(
            {
              RCR: { weekly_pct_left: 71.6 },
              CCR: { weekly_pct_left: 75 },
              'RCR Backup': { weekly_pct_left: 80 },
              'CCR Backup': { weekly_pct_left: 85 },
              'RCR MM': { weekly_pct_left: 90 },
              'CCR MM': { weekly_pct_left: 92 },
            },
            NOW.toISOString(),
          ),
        ),
        makeRepos(),
      ).feed();
    }

    it('reads the pod terms: flip anchor, spendable - room reserve, pool rollover', async () => {
      const feed = await podFeed();
      const main = feed.wallets_v2!.find((c) => c.name === 'MAIN')!;
      // zai-max: room == spendable today, so the unlocked reserve is 0.0 —
      // a REAL 0, not a missing one. The pool rollover is likewise a real 0.
      expect(main.reserve_today_pct).toBe(0);
      expect(main.rollover_pct).toBe(0);
      expect(main.day_resets_at).toBe('2026-11-30T23:13:10Z');
      const backup = feed.wallets_v2!.find((c) => c.name === 'BACKUP')!;
      // zai-pro: reserve still 0.0, but the pool carries 19.149086.
      expect(backup.reserve_today_pct).toBe(0);
      expect(backup.rollover_pct).toBeCloseTo(19.149086, 6);
      expect(backup.day_resets_at).toBe('2026-11-30T22:44:13Z');
      const mm = feed.wallets_v2!.find((c) => c.name === 'MM')!;
      // minimax: spendable 14.932441 - room 10.646727 = 4.285714 unlocked.
      expect(mm.reserve_today_pct).toBeCloseTo(4.285714, 6);
      expect(mm.rollover_pct).toBe(0);
      expect(mm.day_resets_at).toBe('2026-11-30T12:06:01Z');
    });

    it('v1 rows are unchanged: allowed_today_pct is the pod usable_pct verbatim', async () => {
      const feed = await podFeed();
      expect(feed.wallets.MAIN.allowed_today_pct).toBeCloseTo(13.057931, 6);
      expect(feed.wallets.MAIN.formula.base_pct).toBe(10);
      expect(feed.wallets.BACKUP.allowed_today_pct).toBeCloseTo(26.617632, 6);
      expect(feed.wallets.MM.allowed_today_pct).toBeCloseTo(14.932441, 6);
      // the governor parked MM in this pod copy (halt true / allow false)
      expect(feed.wallets.MM.halted).toBe(true);
      // the v2 card carries the SAME line — never a second calculation
      const mm = feed.wallets_v2!.find((c) => c.name === 'MM')!;
      expect(mm.allowed_today_pct).toBeCloseTo(feed.wallets.MM.allowed_today_pct!, 6);
    });

    it('the chained shape still wins when a decision carries BOTH shapes', async () => {
      const bothPath = join(rationDir, 'both-shapes.json');
      writeFileSync(
        bothPath,
        JSON.stringify({
          updated_at: 1795356000,
          day_start_utc: '10:00',
          last_status: {
            accounts: {
              'zai-max': {
                acct_keys: ['RCR', 'CCR'],
                decision: {
                  account: 'zai-max',
                  allow: true,
                  halt: false,
                  usable_pct: 24.887173,
                  base_pct: 10.0,
                  reserve_unlocked_pct: 4.285714,
                  rollover_seed_pct: 10.601459,
                  rollover_pool_pct: 19.0,
                  day_unlocks_at_iso: '2026-11-23T23:13:10.000Z',
                  own_day_flip_at: '2026-12-01T23:13:10Z',
                  v42_spendable_today_pct: 30.0,
                  v42_room_pct: 25.0,
                },
              },
            },
          },
        }),
      );
      process.env.MANIFEST_GEMINI_LEDGER_FILE = join(rationDir, 'no-such-ledger.csv');
      process.env.MANIFEST_RET670_RATION_FILE = bothPath;
      const feed = await makeService(
        makeQuota(
          snapshot(
            { RCR: { weekly_pct_left: 71.6 }, CCR: { weekly_pct_left: 75 } },
            NOW.toISOString(),
          ),
        ),
        makeRepos(),
      ).feed();
      const main = feed.wallets_v2!.find((c) => c.name === 'MAIN')!;
      // reserve_unlocked_pct wins over the pod subtraction (30 - 25 = 5)
      expect(main.reserve_today_pct).toBeCloseTo(4.285714, 6);
      // rollover_seed_pct wins over the pod pool
      expect(main.rollover_pct).toBeCloseTo(10.601459, 6);
      // day_unlocks_at_iso wins over own_day_flip_at
      expect(main.day_resets_at).toBe('2026-11-23T23:13:10.000Z');
    });

    it('the v41 pair is the pod fallback when the v42 pair is missing', async () => {
      const v41Path = join(rationDir, 'v41-shape.json');
      writeFileSync(
        v41Path,
        JSON.stringify({
          updated_at: 1795356000,
          day_start_utc: '10:00',
          last_status: {
            accounts: {
              'zai-max': {
                acct_keys: ['RCR', 'CCR'],
                decision: {
                  account: 'zai-max',
                  allow: true,
                  halt: false,
                  usable_pct: 14.932441,
                  base_pct: 10.0,
                  rollover_pool_pct: 0.0,
                  own_day_flip_at: '2026-11-30T23:13:10Z',
                  v41_spendable_today_pct: 14.932441,
                  v41_provider_truth: { room_pct: 10.646727 },
                },
              },
            },
          },
        }),
      );
      process.env.MANIFEST_GEMINI_LEDGER_FILE = join(rationDir, 'no-such-ledger.csv');
      process.env.MANIFEST_RET670_RATION_FILE = v41Path;
      const feed = await makeService(
        makeQuota(
          snapshot(
            { RCR: { weekly_pct_left: 71.6 }, CCR: { weekly_pct_left: 75 } },
            NOW.toISOString(),
          ),
        ),
        makeRepos(),
      ).feed();
      const main = feed.wallets_v2!.find((c) => c.name === 'MAIN')!;
      expect(main.reserve_today_pct).toBeCloseTo(4.285714, 6);
      expect(main.rollover_pct).toBe(0);
      expect(main.day_resets_at).toBe('2026-11-30T23:13:10Z');
    });

    it('day_resets_at stays null when the decision carries neither anchor', async () => {
      const barePath = join(rationDir, 'bare-shape.json');
      writeFileSync(
        barePath,
        JSON.stringify({
          updated_at: 1795356000,
          day_start_utc: '10:00',
          last_status: {
            accounts: {
              'zai-max': {
                acct_keys: ['RCR', 'CCR'],
                decision: {
                  account: 'zai-max',
                  allow: true,
                  halt: false,
                  usable_pct: 10.0,
                  base_pct: 10.0,
                },
              },
            },
          },
        }),
      );
      process.env.MANIFEST_GEMINI_LEDGER_FILE = join(rationDir, 'no-such-ledger.csv');
      process.env.MANIFEST_RET670_RATION_FILE = barePath;
      const feed = await makeService(
        makeQuota(
          snapshot(
            { RCR: { weekly_pct_left: 71.6 }, CCR: { weekly_pct_left: 75 } },
            NOW.toISOString(),
          ),
        ),
        makeRepos(),
      ).feed();
      const main = feed.wallets_v2!.find((c) => c.name === 'MAIN')!;
      expect(main.day_resets_at).toBeNull();
      expect(main.reserve_today_pct).toBeNull();
    });
  });

  describe('computeWalletPaceGear (RET-1448 independent per-wallet gears)', () => {
    it('paces 30-day Alibaba in cruise simultaneously with 7-day OpenAI in conserve', () => {
      const alibaba = computeWalletPaceGear({
        actualLeftPct: 31.94,
        remainingDays: 6,
        totalDays: 30,
        exemptDailyQuota: false,
      });
      const openai = computeWalletPaceGear({
        actualLeftPct: 20.0,
        remainingDays: 4,
        totalDays: 7,
        exemptDailyQuota: false,
      });
      expect(alibaba).toEqual({
        expected_left_pct: 20,
        margin_pct: 11.94,
        pace_gear: 'cruise',
      });
      expect(openai).toEqual({
        expected_left_pct: 57.14,
        margin_pct: -37.14,
        pace_gear: 'conserve',
      });
    });

    it('paces 7-day OpenAI Day 1 at 84% left as normal unless exempt_daily_quota promotes to cruise', () => {
      const normal = computeWalletPaceGear({
        actualLeftPct: 84.0,
        remainingDays: 6,
        totalDays: 7,
        exemptDailyQuota: false,
      });
      const cruise = computeWalletPaceGear({
        actualLeftPct: 84.0,
        remainingDays: 6,
        totalDays: 7,
        exemptDailyQuota: true,
      });
      expect(normal.pace_gear).toBe('normal');
      expect(cruise.pace_gear).toBe('cruise');
    });
  });
});
