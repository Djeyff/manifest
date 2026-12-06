import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  MANUAL_ACTION_RATE_LIMIT_MS,
  MANUAL_OTHERS_RULING,
  PAUSE_OTHERS_TAG,
  WalletConsoleService,
  manualBoostState,
} from './wallet-console.service';
import { WalletSettings, WalletSettingsAudit } from '../../entities/wallet-settings.entity';
import { WalletOwnerIntent } from '../../entities/wallet-owner-intent.entity';
import { Wallet } from '../../entities/wallet.entity';

/**
 * RET-1012-G5 hermetic suite: pause-all-except-one / release-others.
 *
 * Everything runs on THROWAWAY TEST LABELS (`*-TEST` -> accounts `*-test`)
 * inside in-memory repo fakes — no live wallet is ever touched. The published
 * governor doc is a temp fixture file (same reader the console already uses).
 *
 * Contract under test:
 * - pause-others <kept>: every OTHER governed wallet pauses through the
 *   tick's own writer shape (keys off + psm_park_log manual park + pause
 *   intent) with the note "pause-all-except <kept>, owner" + the ruling
 *   D-2026-12-04-36; the kept wallet is never touched.
 * - a wallet that is already stopped keeps its own reason (never relabelled)
 * - a wallet with a boost (G5) or drain (G2) switch on is skipped + NAMED
 * - release-others releases ONLY wallets whose stop carries the tag; a hand
 *   stop with another note, a governor park (no intent) and a mixed wallet
 *   are never freed
 * - one bulk call per 10 s (429); owner-only (401/403)
 * - the answer lists each wallet with its state read back
 */

const TENANT = 'tenant-1';
const OWNER = 'user-1';
const OTHER = 'user-2';

const W_KEPT = 'wallet-keep';
const W_ALPHA = 'wallet-alpha';
const W_BOOST = 'wallet-boost';
const W_HAND = 'wallet-hand';
const W_BUDGET = 'wallet-budget';
const W_MIXED = 'wallet-mixed';

const T0 = new Date('2026-12-05T21:00:00.000Z');

type Row = Record<string, unknown>;
type MintMock = { mint: jest.Mock };

/** A published governor doc with ONLY the test accounts (no live wallets). */
function writeRationFile(boostOn = false): string {
  const decision = (account: string, label: string, extra: Record<string, unknown> = {}) => ({
    account,
    allow: true,
    halt: false,
    ...extra,
  });
  const doc = {
    generated_at: '2026-12-05T20:55:00Z',
    last_status: {
      at: '2026-12-05T20:55:00Z',
      accounts: {
        'keep-test': {
          acct_keys: ['KEEP-TEST'],
          denomination: 'credits',
          decision: decision('keep-test', 'KEEP-TEST'),
        },
        'alpha-test': {
          acct_keys: ['ALPHA-TEST'],
          denomination: 'credits',
          decision: decision('alpha-test', 'ALPHA-TEST'),
        },
        'boost-test': {
          acct_keys: ['BOOST-TEST'],
          denomination: 'credits',
          decision: decision('boost-test', 'BOOST-TEST', {
            // the real pod-doc stamp shape (ret670_ration_governor
            // _apply_owner_boost): active/asleep/line; when the switch is
            // off the plain line is the BOOST OFF wording.
            boost_switch: {
              wallet: 'boost-test',
              active: boostOn,
              asleep: false,
              until: '2026-12-05T23:13:10Z',
              line: boostOn
                ? 'Boost until 2026-12-05T23:13:10Z (7:13 PM SDT) — boost-test at the fast pace to each 5h window reset; daily line = the headroom AFTER the locked reserve'
                : 'BOOST OFF boost-test — normal pace back, the locked reserve stays locked',
              reserve_locked: true,
            },
          }),
        },
        'hand-test': {
          acct_keys: ['HAND-TEST'],
          denomination: 'credits',
          decision: decision('hand-test', 'HAND-TEST'),
        },
        'bud-test': {
          acct_keys: ['BUD-TEST'],
          denomination: 'credits',
          decision: decision('bud-test', 'BUD-TEST'),
        },
        'mix-a': {
          acct_keys: ['MIX-A'],
          denomination: 'credits',
          decision: decision('mix-a', 'MIX-A'),
        },
        'mix-b': {
          acct_keys: ['MIX-B'],
          denomination: 'credits',
          decision: decision('mix-b', 'MIX-B'),
        },
      },
    },
  };
  const dir = mkdtempSync(join(tmpdir(), 'ret1012g5-others-'));
  const file = join(dir, 'ration.json');
  writeFileSync(file, JSON.stringify(doc), 'utf8');
  return file;
}

function walletRow(id: string, name: string): Wallet {
  return Object.assign(new Wallet(), {
    id,
    tenant_id: TENANT,
    name,
    color: 'slate',
    budget: null,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  });
}

type ProviderRow = {
  id: string;
  label: string;
  provider: string;
  tenant_id: string;
  is_active: boolean;
};

/** House makeRepo semantics (Date hydration, id-based save) + update + In(). */
function makeRepo<T extends object>(rows: T[] = []) {
  const state = { rows: [...rows] as T[] };
  const unwrap = (v: unknown): unknown => {
    const op = v as { type?: string; value?: unknown } | null;
    return op && typeof op === 'object' && op.type === 'in' ? op.value : v;
  };
  const matches = (row: T, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => {
      const want = unwrap(v);
      return Array.isArray(want) ? want.includes((row as Row)[k]) : (row as Row)[k] === want;
    });
  const timeOf = (row: T): number => {
    const c = (row as Row).created_at;
    return c instanceof Date ? c.getTime() : Date.parse(String(c ?? ''));
  };
  const hydrate = (row: T): T => {
    const c = (row as Row).created_at;
    if (c instanceof Date || typeof c !== 'string' || c === '') return row;
    return Object.assign(Object.create(Object.getPrototypeOf(row)), row, { created_at: new Date(c) });
  };
  return {
    state,
    find: jest.fn(async (options?: { where?: Partial<T>; order?: Record<string, string>; take?: number }) => {
      let list = state.rows.filter((row) => matches(row, (options?.where ?? {}) as Record<string, unknown>));
      if (options?.order?.created_at === 'DESC') list = list.sort((a, b) => timeOf(b) - timeOf(a));
      if (typeof options?.take === 'number') list = list.slice(0, options.take);
      return list.map(hydrate);
    }),
    findOne: jest.fn(async (options?: { where?: Partial<T>; order?: Record<string, string> }) => {
      let list = state.rows.filter((row) => matches(row, (options?.where ?? {}) as Record<string, unknown>));
      if (options?.order?.created_at === 'DESC') list = list.sort((a, b) => timeOf(b) - timeOf(a));
      return list.length ? hydrate(list[0]) : null;
    }),
    save: jest.fn(async (row: T) => {
      const id = (row as Row).id;
      const index =
        id === undefined ? -1 : state.rows.findIndex((r) => (r as Row).id !== undefined && (r as Row).id === id);
      if (index >= 0) state.rows[index] = row;
      else state.rows.push(row);
      return row;
    }),
    insert: jest.fn(async (row: T) => {
      state.rows.push(row);
      return row;
    }),
    update: jest.fn(async (criteria: Partial<T>, patch: Partial<T>) => {
      for (const row of state.rows) {
        if (matches(row, criteria as Record<string, unknown>)) Object.assign(row, patch);
      }
      return { affected: state.rows.length };
    }),
  };
}

interface Built {
  service: WalletConsoleService;
  providerRepo: ReturnType<typeof makeRepo<ProviderRow>>;
  intentRepo: ReturnType<typeof makeRepo<WalletOwnerIntent>>;
  auditRepo: ReturnType<typeof makeRepo<WalletSettingsAudit>>;
  ledger: MintMock;
  calls: string[];
  psmRows: Array<unknown[] | undefined>;
}

function buildService(opts: { boostOn?: boolean } = {}): Built {
  const calls: string[] = [];
  const psmRows: Array<unknown[] | undefined> = [];
  const member = (wallet: string, key: string) => ({
    wallet_id: wallet,
    tenant_provider_id: `tp-${key}`,
    tenant_id: TENANT,
  });
  const tenantRepo = makeRepo<{ id: string; owner_user_id: string | null }>([
    { id: TENANT, owner_user_id: OWNER },
  ]);
  const walletRepo = makeRepo<Wallet>([
    walletRow(W_KEPT, 'KEEP'),
    walletRow(W_ALPHA, 'ALPHA'),
    walletRow(W_BOOST, 'BOOSTW'),
    walletRow(W_HAND, 'HANDSTOP'),
    walletRow(W_BUDGET, 'BUDGETW'),
    walletRow(W_MIXED, 'MIXED'),
  ]);
  const memberRepo = makeRepo<{
    wallet_id: string;
    tenant_provider_id: string;
    tenant_id: string;
  }>([
    member(W_KEPT, 'KEEP-TEST'),
    member(W_ALPHA, 'ALPHA-TEST'),
    member(W_BOOST, 'BOOST-TEST'),
    member(W_HAND, 'HAND-TEST'),
    member(W_BUDGET, 'BUD-TEST'),
    member(W_MIXED, 'MIX-A'),
    member(W_MIXED, 'MIX-B'),
  ]);
  const provider = (label: string): ProviderRow => ({
    id: `tp-${label}`,
    label,
    provider: 'zai',
    tenant_id: TENANT,
    is_active: true,
  });
  const providerRepo = makeRepo<ProviderRow>([
    provider('KEEP-TEST'),
    provider('ALPHA-TEST'),
    provider('BOOST-TEST'),
    provider('HAND-TEST'),
    provider('BUD-TEST'),
    provider('MIX-A'),
    provider('MIX-B'),
  ]);
  const settingsRepo = makeRepo<WalletSettings>([
    // the budget wallet: governor-parked (settings.parked), no owner intent
    Object.assign(new WalletSettings(), {
      wallet_id: W_BUDGET,
      tenant_id: TENANT,
      parked: true,
    }),
  ]);
  const auditRepo = makeRepo<WalletSettingsAudit>([]);
  const intentRepo = makeRepo<WalletOwnerIntent>([]);
  const ledger: MintMock = {
    mint: jest.fn(async () => ({
      id: 'D-2026-12-05-98',
      minted_at: T0.toISOString(),
      persisted: true,
    })),
  };
  const dataSource = {
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      calls.push('psm.insert');
      psmRows.push(params as unknown[] | undefined);
      void sql;
      return [];
    }),
  };
  const service = new WalletConsoleService(
    tenantRepo as never,
    walletRepo as never,
    memberRepo as never,
    providerRepo as never,
    settingsRepo as never,
    auditRepo as never,
    ledger as never,
    intentRepo as never,
    dataSource as never,
  );
  return { service, providerRepo, intentRepo, auditRepo, ledger, calls, psmRows };
}

describe('wallet pause-others / release-others (RET-1012-G5)', () => {
  const previousRation = process.env.MANIFEST_RET670_RATION_FILE;

  beforeEach(() => {
    process.env.MANIFEST_RET670_RATION_FILE = writeRationFile(false);
  });

  afterEach(() => {
    jest.useRealTimers();
    if (previousRation === undefined) delete process.env.MANIFEST_RET670_RATION_FILE;
    else process.env.MANIFEST_RET670_RATION_FILE = previousRation;
  });

  it('pause-others pauses every other governed wallet through the tick writer, keeps stopped wallets\' own reasons, names switch-armed wallets', async () => {
    jest.useFakeTimers({ now: T0.getTime(), doNotFake: ['setTimeout', 'clearTimeout'] });
    // the boost wallet has its G5 switch ARMED -> it must be skipped + named
    process.env.MANIFEST_RET670_RATION_FILE = writeRationFile(true);
    const built = buildService();
    // two pre-existing stops with their OWN reasons (hand + governor park)
    await built.service.pauseWallet(TENANT, OWNER, W_HAND, { note: 'my own hold' });
    built.providerRepo.update({ label: 'BUD-TEST' } as never, { is_active: false } as never);

    const res = await built.service.pauseOthers(TENANT, OWNER, { wallet: W_KEPT });

    expect(res.action).toBe('pause-others');
    expect(res.ruled_by).toBe('D-2026-12-04-36');
    expect(res.kept_wallet).toEqual({ id: W_KEPT, name: 'KEEP' });

    // every other RUNNING governed wallet paused: ALPHA + MIXED
    expect(res.paused.map((p) => p.wallet_id).sort()).toEqual([W_ALPHA, W_MIXED].sort());
    for (const p of res.paused) {
      expect(p.state.state).toBe('paused_by_owner');
      expect(p.keys_flipped!.length).toBeGreaterThan(0);
      expect(p.intent_written).toBe(true);
    }

    // the tick's own writer shape: keys OFF + manual park row + pause intent
    const alphaRow = built.providerRepo.state.rows.find((r) => r.label === 'ALPHA-TEST');
    expect(alphaRow?.is_active).toBe(false);
    const alphaIntent = built.intentRepo.state.rows.find((r) => r.account === 'alpha-test');
    expect(alphaIntent?.action).toBe('pause');
    expect(String(alphaIntent?.reason)).toContain(PAUSE_OTHERS_TAG);
    expect(String(alphaIntent?.reason)).toContain('pause-all-except KEEP, owner');
    expect(String(alphaIntent?.reason)).toContain(`[${MANUAL_OTHERS_RULING}]`);
    const alphaPsm = built.psmRows.find((p) => p?.[1] === 'alpha-test');
    expect(String(alphaPsm?.[0])).toBe('park');
    expect(String(alphaPsm?.[3])).toContain('[park-reason=manual]');
    expect(String(alphaPsm?.[3])).toContain(PAUSE_OTHERS_TAG);

    // already-stopped wallets keep their OWN reason — no new rows, no flips
    const handIntents = built.intentRepo.state.rows.filter((r) => r.account === 'hand-test');
    expect(handIntents).toHaveLength(1); // only the hand pause from above
    expect(String(handIntents[0].reason)).toContain('my own hold');
    expect(String(handIntents[0].reason)).not.toContain(PAUSE_OTHERS_TAG);
    expect(built.providerRepo.state.rows.find((r) => r.label === 'HAND-TEST')?.is_active).toBe(false);
    expect(built.providerRepo.state.rows.find((r) => r.label === 'BUD-TEST')?.is_active).toBe(false);

    const handSkip = res.skipped.find((s) => s.wallet_id === W_HAND);
    expect(handSkip?.why).toContain('already stopped');
    const budgetSkip = res.skipped.find((s) => s.wallet_id === W_BUDGET);
    expect(budgetSkip?.why).toContain('already stopped');
    expect(budgetSkip?.state.state).toBe('parked_by_governor');

    // the kept wallet itself is never touched
    expect(built.providerRepo.state.rows.find((r) => r.label === 'KEEP-TEST')?.is_active).toBe(true);
    expect(res.state.state).toBe('running');
  });

  it('a wallet with a BOOST switch on is skipped and NAMED in the answer', async () => {
    jest.useFakeTimers({ now: T0.getTime(), doNotFake: ['setTimeout', 'clearTimeout'] });
    process.env.MANIFEST_RET670_RATION_FILE = writeRationFile(true);
    const built = buildService({ boostOn: true });
    const res = await built.service.pauseOthers(TENANT, OWNER, { wallet: W_KEPT });
    const skip = res.skipped.find((s) => s.wallet_id === W_BOOST);
    expect(skip?.why).toContain('switch armed');
    expect(skip?.switches?.join(' ')).toContain('boost: Boost until');
    // untouched: key still on, no intent, no psm row
    expect(built.providerRepo.state.rows.find((r) => r.label === 'BOOST-TEST')?.is_active).toBe(true);
    expect(built.intentRepo.state.rows.filter((r) => r.account === 'boost-test')).toHaveLength(0);
  });

  it('is owner-only: 401 for no user, 403 for a non-owner member', async () => {
    await expect(built0().service.pauseOthers(TENANT, null, { wallet: W_KEPT })).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(built0().service.pauseOthers(TENANT, OTHER, { wallet: W_KEPT })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(built0().service.releaseOthers(TENANT, OTHER)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('requires the kept wallet: 400 without it, 404 for an unknown id', async () => {
    const built = buildService();
    await expect(built.service.pauseOthers(TENANT, OWNER, {})).rejects.toBeInstanceOf(BadRequestException);
    await expect(built.service.pauseOthers(TENANT, OWNER, { wallet: 'nope' })).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('is rate-limited: one bulk call per kept wallet per 10 s (429), window not consumed for single-wallet calls', async () => {
    jest.useFakeTimers({ now: T0.getTime(), doNotFake: ['setTimeout', 'clearTimeout'] });
    const built = buildService();
    await built.service.pauseOthers(TENANT, OWNER, { wallet: W_KEPT });
    await expect(built.service.pauseOthers(TENANT, OWNER, { wallet: W_KEPT })).rejects.toBeInstanceOf(
      HttpException,
    );
    // +10 s: the window has passed
    jest.setSystemTime(T0.getTime() + MANUAL_ACTION_RATE_LIMIT_MS);
    await built.service.pauseOthers(TENANT, OWNER, { wallet: W_KEPT });
    // a single-wallet pause right after a bulk call still works (its window
    // is per wallet and was NOT consumed by the bulk walk)
    jest.setSystemTime(T0.getTime() + MANUAL_ACTION_RATE_LIMIT_MS);
    await built.service.pauseWallet(TENANT, OWNER, W_ALPHA, { note: 'single call right after bulk' });
  });

  it('release-others releases ONLY the pause-others stops; hand stops, governor parks and running wallets stay put', async () => {
    jest.useFakeTimers({ now: T0.getTime(), doNotFake: ['setTimeout', 'clearTimeout'] });
    // boost armed -> pause-others skips it -> it is never a tagged stop
    process.env.MANIFEST_RET670_RATION_FILE = writeRationFile(true);
    const built = buildService();
    // the three non-pause-others stops
    await built.service.pauseWallet(TENANT, OWNER, W_HAND, { note: 'my own hold' });
    built.providerRepo.update({ label: 'BUD-TEST' } as never, { is_active: false } as never);
    // the pause-others stop
    await built.service.pauseOthers(TENANT, OWNER, { wallet: W_KEPT });

    const res = await built.service.releaseOthers(TENANT, OWNER, {});
    expect(res.action).toBe('release-others');
    expect(res.ruled_by).toBe('D-2026-12-04-36');

    // exactly the tagged wallets come back, keys ON + resume intent
    expect(res.released.map((r) => r.wallet_id).sort()).toEqual([W_ALPHA, W_MIXED].sort());
    const alphaRow = built.providerRepo.state.rows.find((r) => r.label === 'ALPHA-TEST');
    expect(alphaRow?.is_active).toBe(true);
    const alphaIntents = built.intentRepo.state.rows.filter((r) => r.account === 'alpha-test');
    expect(alphaIntents.at(-1)?.action).toBe('resume');
    expect(String(alphaIntents.at(-1)?.reason)).toContain('pause-all-except undone');
    const unpark = built.psmRows.filter((p) => p?.[0] === 'unpark');
    expect(unpark.length).toBeGreaterThanOrEqual(2);

    // hand stop: never freed, never relabelled
    const handSkip = res.skipped.find((s) => s.wallet_id === W_HAND);
    expect(handSkip?.why).toContain('made by hand');
    expect(built.providerRepo.state.rows.find((r) => r.label === 'HAND-TEST')?.is_active).toBe(false);
    // governor park (no intent): never freed
    const budgetSkip = res.skipped.find((s) => s.wallet_id === W_BUDGET);
    expect(budgetSkip?.why).toContain('not stopped by pause-others');
    expect(built.providerRepo.state.rows.find((r) => r.label === 'BUD-TEST')?.is_active).toBe(false);
    // the kept wallet was never stopped by pause-others
    const keptSkip = res.skipped.find((s) => s.wallet_id === W_KEPT);
    expect(keptSkip?.why).toContain('nothing to release');
    expect(built.providerRepo.state.rows.find((r) => r.label === 'KEEP-TEST')?.is_active).toBe(true);
  });

  it('a wallet with MIXED stops (one tagged, one hand-made with another note) is left alone', async () => {
    jest.useFakeTimers({ now: T0.getTime(), doNotFake: ['setTimeout', 'clearTimeout'] });
    const built = buildService();
    // keys off for both mix labels; mix-a carries OUR tag, mix-b a hand note
    built.providerRepo.update({ label: 'MIX-A' } as never, { is_active: false } as never);
    built.providerRepo.update({ label: 'MIX-B' } as never, { is_active: false } as never);
    built.intentRepo.insert(
      Object.assign(new WalletOwnerIntent(), {
        account: 'mix-a',
        action: 'pause',
        actor: OWNER,
        reason: `manual pause via mnfs quota app [D-2026-12-04-33]: ${PAUSE_OTHERS_TAG} KEEP, owner [${MANUAL_OTHERS_RULING}]`,
        created_at: new Date(T0.getTime() - 2000).toISOString(),
      }),
    );
    built.intentRepo.insert(
      Object.assign(new WalletOwnerIntent(), {
        account: 'mix-b',
        action: 'pause',
        actor: OWNER,
        reason: 'manual pause via mnfs quota app [D-2026-12-04-33]: my own hold',
        created_at: new Date(T0.getTime() - 1000).toISOString(),
      }),
    );

    const res = await built.service.releaseOthers(TENANT, OWNER, {});
    const mixedSkip = res.skipped.find((s) => s.wallet_id === W_MIXED);
    expect(mixedSkip?.why).toContain('mixed stops');
    expect(res.released.map((r) => r.wallet_id)).not.toContain(W_MIXED);
    // both keys stay OFF — a hand stop is never freed here
    expect(built.providerRepo.state.rows.find((r) => r.label === 'MIX-A')?.is_active).toBe(false);
    expect(built.providerRepo.state.rows.find((r) => r.label === 'MIX-B')?.is_active).toBe(false);
  });

  it('manualBoostState reads the published boost_switch (on/off) like manualDrainState', async () => {
    process.env.MANIFEST_RET670_RATION_FILE = writeRationFile(true);
    expect(manualBoostState('boost-test').on).toBe(true);
    expect(manualBoostState('boost-test').line).toContain('Boost until');
    expect(manualBoostState('alpha-test').on).toBe(false);
    process.env.MANIFEST_RET670_RATION_FILE = writeRationFile(false);
    expect(manualBoostState('boost-test').on).toBe(false);
  });
});

/** A bare service build for owner-gate assertions (no fake timers needed). */
function built0(): Built {
  return buildService();
}
