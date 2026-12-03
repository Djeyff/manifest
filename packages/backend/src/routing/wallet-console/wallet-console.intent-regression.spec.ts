import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { BadRequestException, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { WalletConsoleService } from './wallet-console.service';
import { WalletConsoleController } from './wallet-console.controller';
import { QuotaBoardService } from './quota-board.service';
import { BudgetDailyService } from './budget-daily.service';
import { PublicQuotaService } from './public-quota.service';
import { WalletOverviewService } from './overview.service';
import { WalletSettings, WalletSettingsAudit } from '../../entities/wallet-settings.entity';
import { WalletOwnerIntent } from '../../entities/wallet-owner-intent.entity';
import { Wallet } from '../../entities/wallet.entity';

const TENANT = 'tenant-1';
const OWNER = 'user-1';
const OTHER = 'user-2';
const WALLET = 'wallet-1';
const T0 = new Date('2026-11-26T12:00:00.000Z');
const iso = (ms: number) => new Date(T0.getTime() + ms).toISOString();

type Row = Record<string, unknown>;

/** The decision-ledger stand-in: one mint method. */
type MintFn = (...args: unknown[]) => Promise<unknown>;

type MintMock = { mint: MintFn };

/**
 * A published RET-670-V3 governor state: RCR -> zai-max, MM -> minimax.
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
        },
      },
      minimax: {
        acct_keys: ['MM'],
        denomination: 'credits',
        weekly_pool: 1000,
        spent_week_pct: 10,
        spent_today_pct: 1,
        decision: {
          account: 'minimax',
          allow: true,
          halt: false,
          usable_pct: 90,
          spent_today_pct: 1,
          remaining_today_pct: 9,
          base_pct: 10,
          rollover_pool_pct: 0,
          floor_pct: 4,
          drain_day: false,
          drain_window: false,
          day_index: 0,
          day_number: 1,
          ration_model: 'owner-v3',
        },
      },
    },
  },
};

function writeRationFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ret776b-regression-ration-'));
  const file = join(dir, 'ration.json');
  writeFileSync(file, JSON.stringify(RATION_STATE), 'utf8');
  return file;
}

function walletRow(): Wallet {
  return Object.assign(new Wallet(), {
    id: WALLET,
    tenant_id: TENANT,
    name: 'MAIN',
    color: 'indigo',
    budget: null,
    created_at: '2026-11-21T00:00:00.000Z',
    updated_at: '2026-11-21T00:00:00.000Z',
  });
}

/**
 * In-memory repository fake that hydrates `created_at` the way TypeORM
 * 0.3.x really does for a `timestamp` column: as a JS Date
 * (DateUtils.normalizeHydratedValue). Comparing a Date against an ISO
 * string with `>=` is always false — that was the B1 defect.
 *
 * `save` matches by `id` ONLY (never by wallet_id): audit rows carry a uuid,
 * so every save is a distinct row and an audit COUNT assertion is real.
 */
function makeRepo<T extends object>(rows: T[] = [], hydrateDate = true) {
  const state = { rows: [...rows] as T[] };
  const matches = (row: T, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => (row as Row)[k] === v);
  const timeOf = (row: T): number => {
    const c = (row as Row).created_at;
    return c instanceof Date ? c.getTime() : Date.parse(String(c ?? ''));
  };
  const project = (row: T): T => {
    if (!hydrateDate) return row;
    const c = (row as Row).created_at;
    if (c instanceof Date) return row;
    if (typeof c !== 'string' || c === '') return row;
    return Object.assign(Object.create(Object.getPrototypeOf(row)), row, {
      created_at: new Date(c),
    });
  };
  const desc = (list: T[]) => [...list].sort((a, b) => timeOf(b) - timeOf(a));
  return {
    state,
    find: jest.fn(
      async (options?: { where?: Partial<T>; order?: Record<string, string>; take?: number }) => {
        let list = state.rows.filter((row) =>
          matches(row, (options?.where ?? {}) as Record<string, unknown>),
        );
        if (options?.order?.created_at === 'DESC') list = desc(list);
        if (typeof options?.take === 'number') list = list.slice(0, options.take);
        return list.map(project);
      },
    ),
    findOne: jest.fn(async (options?: { where?: Partial<T>; order?: Record<string, string> }) => {
      let list = state.rows.filter((row) =>
        matches(row, (options?.where ?? {}) as Record<string, unknown>),
      );
      if (options?.order?.created_at === 'DESC') list = desc(list);
      return list.length ? project(list[0]) : null;
    }),
    // Match by `id` only — an audit row is never collapsed into a sibling.
    save: jest.fn(async (row: T) => {
      const id = (row as Row).id;
      const index =
        id === undefined
          ? -1
          : state.rows.findIndex((r) => (r as Row).id !== undefined && (r as Row).id === id);
      if (index >= 0) state.rows[index] = row;
      else state.rows.push(row);
      return row;
    }),
    insert: jest.fn(async (row: T) => {
      state.rows.push(row);
      return row;
    }),
  };
}

interface Built {
  service: WalletConsoleService;
  intentRepo: ReturnType<typeof makeRepo<WalletOwnerIntent>>;
  auditRepo: ReturnType<typeof makeRepo<WalletSettingsAudit>>;
  ledger: MintMock;
  calls: string[];
}

function buildService(
  opts: {
    labels?: string[];
    hydrateDate?: boolean;
    ledgerMint?: MintFn;
  } = {},
): Built {
  const labels = opts.labels ?? ['RCR'];
  const hydrate = opts.hydrateDate ?? true;
  const calls: string[] = [];
  const tenantRepo = makeRepo<{ id: string; owner_user_id: string | null }>(
    [{ id: TENANT, owner_user_id: OWNER }],
    hydrate,
  );
  const walletRepo = makeRepo<Wallet>([walletRow()], hydrate);
  const memberRepo = makeRepo<{ wallet_id: string; tenant_provider_id: string; tenant_id: string }>(
    labels.map((label) => ({
      wallet_id: WALLET,
      tenant_provider_id: `tp-${label}`,
      tenant_id: TENANT,
    })),
    hydrate,
  );
  const providerRepo = makeRepo<{
    id: string;
    label: string;
    provider: string;
    tenant_id: string;
    is_active: boolean;
  }>(
    labels.map((label) => ({
      id: `tp-${label}`,
      label,
      provider: label.startsWith('MM') ? 'minimax' : 'zai',
      tenant_id: TENANT,
      is_active: true,
    })),
    hydrate,
  );
  const settingsRepo = makeRepo<WalletSettings>([], hydrate);
  const auditRepo = makeRepo<WalletSettingsAudit>([], hydrate);
  const intentRepo = makeRepo<WalletOwnerIntent>([], hydrate);
  const originalInsert = intentRepo.insert.getMockImplementation();
  intentRepo.insert.mockImplementation(async (row: WalletOwnerIntent) => {
    calls.push('intent.insert');
    return originalInsert ? originalInsert(row) : row;
  });
  const originalSave = auditRepo.save.getMockImplementation();
  auditRepo.save.mockImplementation(async (row: WalletSettingsAudit) => {
    calls.push('audit.save');
    return originalSave ? originalSave(row) : row;
  });
  const mint: MintFn =
    opts.ledgerMint ??
    (async () => {
      calls.push('ledger.mint');
      return { id: 'D-2026-11-26-01', minted_at: T0.toISOString(), persisted: true };
    });
  const ledger: MintMock = { mint: jest.fn(mint) };
  const service = new WalletConsoleService(
    tenantRepo as never,
    walletRepo as never,
    memberRepo as never,
    providerRepo as never,
    settingsRepo as never,
    auditRepo as never,
    ledger as never,
    intentRepo as never,
  );
  return { service, intentRepo, auditRepo, ledger, calls };
}

function freezeClock(at: Date): void {
  jest.useFakeTimers({
    now: at.getTime(),
    doNotFake: [
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'setImmediate',
      'clearImmediate',
      'queueMicrotask',
      'nextTick',
      'hrtime',
      'performance',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'requestIdleCallback',
      'cancelIdleCallback',
    ],
  });
}

describe('wallet-console owner intent regressions (RET-776-B review rework)', () => {
  const previousRation = process.env.MANIFEST_RET670_RATION_FILE;

  beforeEach(() => {
    process.env.MANIFEST_RET670_RATION_FILE = writeRationFile();
  });

  afterEach(() => {
    jest.useRealTimers();
    if (previousRation === undefined) delete process.env.MANIFEST_RET670_RATION_FILE;
    else process.env.MANIFEST_RET670_RATION_FILE = previousRation;
  });

  describe('B1 — the created_at nudge must fire with Date-hydrated rows', () => {
    it('same-millisecond pause -> resume ends running (the resume row outranks the pause)', async () => {
      freezeClock(T0);
      const { service, intentRepo } = buildService();
      await service.setOwnerIntent(TENANT, OWNER, WALLET, { action: 'pause' });
      const resumed = await service.setOwnerIntent(TENANT, OWNER, WALLET, { action: 'resume' });
      const stamps = intentRepo.state.rows.map((r) => (r as unknown as Row).created_at as string);
      // The nudge fires: the second stamp is 1 ms past the first one.
      expect(stamps).toEqual([iso(0), iso(1)]);
      expect(resumed.changed).toBe(true);
      expect(resumed.state.state).toBe('running');
      expect(resumed.state.last_intent?.action).toBe('resume');
    });

    it('a pause stamped 300 ms in the future (clock skew) is still outranked by the resume', async () => {
      freezeClock(T0);
      const { service, intentRepo } = buildService();
      intentRepo.state.rows.push(
        Object.assign(new WalletOwnerIntent(), {
          account: 'zai-max',
          action: 'pause',
          actor: OWNER,
          reason: '',
          created_at: iso(300),
        }),
      );
      const resumed = await service.setOwnerIntent(TENANT, OWNER, WALLET, { action: 'resume' });
      expect(resumed.changed).toBe(true);
      expect((intentRepo.state.rows[1] as unknown as Row).created_at).toBe(iso(301));
      expect(resumed.state.state).toBe('running');
      expect(resumed.state.last_intent?.action).toBe('resume');
    });

    it('the reported intent.at is the stamp actually written', async () => {
      freezeClock(T0);
      const { service } = buildService();
      const first = await service.setOwnerIntent(TENANT, OWNER, WALLET, { action: 'pause' });
      expect(first.intent?.at).toBe(iso(0));
      const second = await service.setOwnerIntent(TENANT, OWNER, WALLET, { action: 'resume' });
      expect(second.intent?.at).toBe(iso(1));
    });
  });

  describe('S1 — the intent rows are written BEFORE the receipts', () => {
    it('write order is intent rows, then the ledger mint, then the audit row', async () => {
      freezeClock(T0);
      const { service, calls } = buildService();
      await service.setOwnerIntent(TENANT, OWNER, WALLET, { action: 'pause' });
      expect(calls).toEqual(['intent.insert', 'ledger.mint', 'audit.save']);
    });

    it('a 23505 (concurrent identical write) writes no mint and no audit and answers changed:false', async () => {
      freezeClock(T0);
      const { service, intentRepo, auditRepo, calls } = buildService();
      const violation = Object.assign(new Error('duplicate key value'), { code: '23505' });
      intentRepo.insert.mockImplementation(async () => {
        calls.push('intent.insert');
        throw violation;
      });
      const result = await service.setOwnerIntent(TENANT, OWNER, WALLET, { action: 'pause' });
      expect(result.changed).toBe(false);
      expect(result.ruling).toBeNull();
      expect(result.audit_id).toBeNull();
      expect(auditRepo.save).not.toHaveBeenCalled();
      expect(calls).toEqual(['intent.insert']);
    });

    it('a mint failure AFTER the intent landed is logged, never thrown', async () => {
      freezeClock(T0);
      const ledgerMint = jest.fn(async () => {
        throw new Error('ledger sink is down');
      });
      const { service, intentRepo } = buildService({ ledgerMint });
      const result = await service.setOwnerIntent(TENANT, OWNER, WALLET, { action: 'pause' });
      expect(result.changed).toBe(true);
      expect(result.ruling).toBeNull();
      expect(intentRepo.state.rows).toHaveLength(1);
    });

    it('an audit failure AFTER the intent landed is logged, never thrown', async () => {
      freezeClock(T0);
      const { service, intentRepo, auditRepo } = buildService();
      auditRepo.save.mockImplementation(async () => {
        throw new Error('audit insert failed');
      });
      const result = await service.setOwnerIntent(TENANT, OWNER, WALLET, { action: 'pause' });
      expect(result.changed).toBe(true);
      expect(result.audit_id).toBeNull();
      expect(intentRepo.state.rows).toHaveLength(1);
    });
  });

  describe('S2 — the reason is screened for control characters', () => {
    it('a NUL in the reason is a 400 and nothing is written', async () => {
      freezeClock(T0);
      const { service, intentRepo, auditRepo } = buildService();
      await expect(
        service.setOwnerIntent(TENANT, OWNER, WALLET, { action: 'pause', reason: 'ok\u0000bad' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(intentRepo.state.rows).toHaveLength(0);
      expect(auditRepo.save).not.toHaveBeenCalled();
    });

    it('any other control character is a 400 too', async () => {
      freezeClock(T0);
      const { service } = buildService();
      for (const reason of ['a\nb', 'a\tb', 'a\u0007b', 'a\u001Fb']) {
        await expect(
          service.setOwnerIntent(TENANT, OWNER, WALLET, { action: 'pause', reason }),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
    });

    it('a reason with ordinary text is accepted', async () => {
      freezeClock(T0);
      const { service } = buildService();
      await expect(
        service.setOwnerIntent(TENANT, OWNER, WALLET, { action: 'pause', reason: 'hold it' }),
      ).resolves.toMatchObject({ changed: true });
    });
  });

  describe('S4 — a surviving pause on ANY governed account keeps the wallet paused', () => {
    it('two accounts, one still paused -> paused_by_owner', async () => {
      freezeClock(T0);
      const { service, intentRepo } = buildService({ labels: ['RCR', 'MM'] });
      const paused = await service.setOwnerIntent(TENANT, OWNER, WALLET, { action: 'pause' });
      expect([...paused.accounts].sort()).toEqual(['minimax', 'zai-max']);
      expect(paused.state.state).toBe('paused_by_owner');
      // Another wallet sharing the minimax account resumes it later.
      intentRepo.state.rows.push(
        Object.assign(new WalletOwnerIntent(), {
          account: 'minimax',
          action: 'resume',
          actor: OWNER,
          reason: '',
          created_at: iso(10_000),
        }),
      );
      const view = await service.getWalletState(TENANT, OWNER, WALLET);
      expect(view.state).toBe('paused_by_owner');
      expect(view.keys_active).toBe(true);
    });

    it('resuming every account releases the wallet', async () => {
      freezeClock(T0);
      const { service } = buildService({ labels: ['RCR', 'MM'] });
      await service.setOwnerIntent(TENANT, OWNER, WALLET, { action: 'pause' });
      const resumed = await service.setOwnerIntent(TENANT, OWNER, WALLET, { action: 'resume' });
      expect(resumed.changed).toBe(true);
      expect(resumed.state.state).toBe('running');
    });
  });

  describe('return shape', () => {
    it('changed:false answers ALL governed accounts, changed:true only the written ones', async () => {
      freezeClock(T0);
      const { service } = buildService({ labels: ['RCR', 'MM'] });
      const written = await service.setOwnerIntent(TENANT, OWNER, WALLET, { action: 'pause' });
      expect(written.changed).toBe(true);
      expect([...written.accounts].sort()).toEqual(['minimax', 'zai-max']);
      const repeat = await service.setOwnerIntent(TENANT, OWNER, WALLET, { action: 'pause' });
      expect(repeat.changed).toBe(false);
      expect([...repeat.accounts].sort()).toEqual(['minimax', 'zai-max']);
    });
  });
});

describe('wallet-console owner intent over real HTTP (RET-776-B review rework)', () => {
  let app: INestApplication;
  const previousRation = process.env.MANIFEST_RET670_RATION_FILE;
  let currentCtx: { tenantId: string | null; userId: string | null } = {
    tenantId: TENANT,
    userId: OWNER,
  };

  beforeEach(async () => {
    process.env.MANIFEST_RET670_RATION_FILE = writeRationFile();
    const built = buildService();
    const moduleRef = await Test.createTestingModule({
      controllers: [WalletConsoleController],
      providers: [
        { provide: WalletConsoleService, useValue: built.service },
        { provide: QuotaBoardService, useValue: { board: jest.fn(async () => ({})) } },
        { provide: BudgetDailyService, useValue: { daily: jest.fn(async () => ({})) } },
        { provide: PublicQuotaService, useValue: { feed: jest.fn(async () => ({ wallets: {} })) } },
        // RET-856-A: the controller's 5th dependency (not exercised by these intent routes).
        { provide: WalletOverviewService, useValue: { overview: jest.fn(async () => ({})) } },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.use((req: { tenantContext?: unknown }, _res: unknown, next: () => void) => {
      req.tenantContext = currentCtx;
      next();
    });
    await app.init();
  });

  afterEach(async () => {
    currentCtx = { tenantId: TENANT, userId: OWNER };
    await app?.close();
    if (previousRation === undefined) delete process.env.MANIFEST_RET670_RATION_FILE;
    else process.env.MANIFEST_RET670_RATION_FILE = previousRation;
  });

  it('answers 401 for a null user on POST /intent and GET /state (the REAL service)', async () => {
    currentCtx = { tenantId: TENANT, userId: null };
    const post = await request(app.getHttpServer())
      .post(`/api/v1/wallets/${WALLET}/intent`)
      .send({ action: 'pause' });
    const state = await request(app.getHttpServer()).get(`/api/v1/wallets/${WALLET}/state`);
    expect(post.status).toBe(401);
    expect(state.status).toBe(401);
  });

  it('keeps 403 for a non-owner caller', async () => {
    currentCtx = { tenantId: TENANT, userId: OTHER };
    const post = await request(app.getHttpServer())
      .post(`/api/v1/wallets/${WALLET}/intent`)
      .send({ action: 'pause' });
    const state = await request(app.getHttpServer()).get(`/api/v1/wallets/${WALLET}/state`);
    expect(post.status).toBe(403);
    expect(state.status).toBe(403);
  });

  it('keeps 404 without a tenant context and for an unknown wallet', async () => {
    currentCtx = { tenantId: null, userId: OWNER };
    const noTenantPost = await request(app.getHttpServer())
      .post(`/api/v1/wallets/${WALLET}/intent`)
      .send({ action: 'pause' });
    const noTenantState = await request(app.getHttpServer()).get(`/api/v1/wallets/${WALLET}/state`);
    currentCtx = { tenantId: TENANT, userId: OWNER };
    const unknownPost = await request(app.getHttpServer())
      .post('/api/v1/wallets/wallet-nope/intent')
      .send({ action: 'pause' });
    const unknownState = await request(app.getHttpServer()).get(
      '/api/v1/wallets/wallet-nope/state',
    );
    expect(noTenantPost.status).toBe(404);
    expect(noTenantState.status).toBe(404);
    expect(unknownPost.status).toBe(404);
    expect(unknownState.status).toBe(404);
  });
});
