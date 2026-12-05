import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  INestApplication,
  UnauthorizedException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import {
  MANUAL_ACTION_RATE_LIMIT_MS,
  MANUAL_ACTION_RULING,
  WalletConsoleService,
} from './wallet-console.service';
import { WalletConsoleController } from './wallet-console.controller';
import { PublicQuotaService } from './public-quota.service';
import { QuotaBoardService } from './quota-board.service';
import { BudgetDailyService } from './budget-daily.service';
import { WalletSettings, WalletSettingsAudit } from '../../entities/wallet-settings.entity';
import { WalletOwnerIntent } from '../../entities/wallet-owner-intent.entity';
import { Wallet } from '../../entities/wallet.entity';

/**
 * RET-1012-G3 hermetic suite: owner-only manual Pause / Release per wallet.
 *
 * Everything runs on a THROWAWAY TEST LABEL (`G3-TEST` -> account `g3-test`)
 * inside in-memory repo fakes — no live wallet is ever touched. The published
 * governor doc is a temp fixture file (same reader the console already uses).
 *
 * Contract under test:
 * - owner-only (401 for no user, 403 for a non-owner member)
 * - pause = keys off + psm_park_log `manual` row (reason cites the owner
 *   order D-2026-12-04-33 in square brackets) + wallet_owner_intents pause
 * - release = keys on + matching unpark row + resume intent
 * - both write an audit row (who, when, wallet, note) + a ledger ruling
 * - 409 while a drain switch (RET-1012-G2) is armed for the wallet
 * - rate limit: one call per wallet per 10 s (429)
 * - the response carries the read-back state
 */

const TENANT = 'tenant-1';
const OWNER = 'user-1';
const OTHER = 'user-2';
const WALLET = 'wallet-test';
const TEST_LABEL = 'G3-TEST';
const TEST_ACCOUNT = 'g3-test';
const T0 = new Date('2026-12-05T15:00:00.000Z');
const iso = (ms: number) => new Date(T0.getTime() + ms).toISOString();

type Row = Record<string, unknown>;
type MintFn = (...args: unknown[]) => Promise<unknown>;
type MintMock = { mint: MintFn };

/** A published governor doc with ONLY the test account (no live wallets). */
function writeRationFile(drain?: unknown): string {
  const doc = {
    generated_at: '2026-12-05T14:55:00Z',
    last_status: {
      at: '2026-12-05T14:55:00Z',
      accounts: {
        [TEST_ACCOUNT]: {
          acct_keys: [TEST_LABEL],
          denomination: 'credits',
          decision: { account: TEST_ACCOUNT, allow: true, halt: false },
        },
      },
    },
  };
  if (drain !== undefined) {
    (doc.last_status.accounts[TEST_ACCOUNT].decision as Record<string, unknown>).drain_switch =
      drain;
  }
  const dir = mkdtempSync(join(tmpdir(), 'ret1012g3-ration-'));
  const file = join(dir, 'ration.json');
  writeFileSync(file, JSON.stringify(doc), 'utf8');
  return file;
}

function walletRow(): Wallet {
  return Object.assign(new Wallet(), {
    id: WALLET,
    tenant_id: TENANT,
    name: 'G3TEST',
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
  const desc = (list: T[]) => [...list].sort((a, b) => timeOf(b) - timeOf(a));
  return {
    state,
    find: jest.fn(async (options?: { where?: Partial<T>; order?: Record<string, string>; take?: number }) => {
      let list = state.rows.filter((row) => matches(row, (options?.where ?? {}) as Record<string, unknown>));
      if (options?.order?.created_at === 'DESC') list = desc(list);
      if (typeof options?.take === 'number') list = list.slice(0, options.take);
      return list.map(hydrate);
    }),
    findOne: jest.fn(async (options?: { where?: Partial<T>; order?: Record<string, string> }) => {
      let list = state.rows.filter((row) => matches(row, (options?.where ?? {}) as Record<string, unknown>));
      if (options?.order?.created_at === 'DESC') list = desc(list);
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
  dataSource: { query: jest.Mock };
}

function buildService(opts: { providerActive?: boolean } = {}): Built {
  const calls: string[] = [];
  const psmRows: Array<unknown[] | undefined> = [];
  const tenantRepo = makeRepo<{ id: string; owner_user_id: string | null }>([
    { id: TENANT, owner_user_id: OWNER },
  ]);
  const walletRepo = makeRepo<Wallet>([walletRow()]);
  const memberRepo = makeRepo<{
    wallet_id: string;
    tenant_provider_id: string;
    tenant_id: string;
  }>([{ wallet_id: WALLET, tenant_provider_id: `tp-${TEST_LABEL}`, tenant_id: TENANT }]);
  const providerRepo = makeRepo<ProviderRow>([
    {
      id: `tp-${TEST_LABEL}`,
      label: TEST_LABEL,
      provider: 'zai',
      tenant_id: TENANT,
      is_active: opts.providerActive ?? true,
    },
  ]);
  const settingsRepo = makeRepo<WalletSettings>([]);
  const auditRepo = makeRepo<WalletSettingsAudit>([]);
  const intentRepo = makeRepo<WalletOwnerIntent>([]);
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
  const ledger: MintMock = {
    mint: jest.fn(async (...args: unknown[]) => {
      calls.push('ledger.mint');
      void args;
      return { id: 'D-2026-12-05-99', minted_at: T0.toISOString(), persisted: true };
    }),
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
  return { service, providerRepo, intentRepo, auditRepo, ledger, calls, psmRows, dataSource };
}

describe('wallet manual pause/release (RET-1012-G3)', () => {
  const previousRation = process.env.MANIFEST_RET670_RATION_FILE;

  beforeEach(() => {
    process.env.MANIFEST_RET670_RATION_FILE = writeRationFile();
  });

  afterEach(() => {
    jest.useRealTimers();
    if (previousRation === undefined) delete process.env.MANIFEST_RET670_RATION_FILE;
    else process.env.MANIFEST_RET670_RATION_FILE = previousRation;
  });

  it('pause flips the test key off, writes the manual park row + pause intent + audit + ruling', async () => {
    jest.useFakeTimers({ now: T0.getTime(), doNotFake: ['setTimeout', 'clearTimeout'] });
    const { service, providerRepo, intentRepo, auditRepo, ledger, calls, psmRows } = buildService();
    const result = await service.pauseWallet(TENANT, OWNER, WALLET, { note: 'hold for the audit' });

    expect(result.changed).toBe(true);
    expect(result.action).toBe('pause');
    expect(result.accounts).toEqual([TEST_ACCOUNT]);
    expect(result.keys).toEqual([{ label: TEST_LABEL, is_active: false }]);
    // keys off, the guard's own writer shape
    expect(providerRepo.state.rows[0].is_active).toBe(false);
    // psm_park_log row: park, the test account, the label, reason cites the
    // owner order in square brackets + the manual park-reason tag
    expect(calls).toContain('psm.insert');
    expect(psmRows).toHaveLength(1);
    const row = psmRows[0] as unknown[];
    expect(row[0]).toBe('park');
    expect(row[1]).toBe(TEST_ACCOUNT);
    expect(row[2]).toBe(TEST_LABEL);
    expect(String(row[3])).toContain('[park-reason=manual]');
    expect(String(row[3])).toContain(`[${MANUAL_ACTION_RULING}]`);
    expect(String(row[3])).toContain('hold for the audit');
    expect(JSON.parse(String(row[4]))).toEqual({ [TEST_LABEL]: { is_active: true, updated_at: expect.any(String) } });
    // intent row: pause, the owner, the citation
    expect(calls).toContain('intent.insert');
    const intent = intentRepo.state.rows[0] as unknown as Row;
    expect(intent.action).toBe('pause');
    expect(intent.actor).toBe(OWNER);
    expect(String(intent.reason)).toContain(`[${MANUAL_ACTION_RULING}]`);
    // audit row: who, when, wallet, note + the minted ruling id
    expect(calls).toContain('audit.save');
    expect(ledger.mint).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'manual.pause', wallet_id: WALLET, actor_user_id: OWNER }),
    );
    const audit = auditRepo.state.rows[0] as unknown as Row;
    expect(audit.action).toBe('manual.pause');
    expect(audit.actor_user_id).toBe(OWNER);
    expect(audit.ruling_id).toBe('D-2026-12-05-99');
    expect(JSON.stringify(audit.after)).toContain('hold for the audit');
    // the response carries the read-back state
    expect(result.state.state).toBe('paused_by_owner');
    expect(result.state.keys_active).toBe(false);
  });

  it('release round-trips the test key back on with the matching rows', async () => {
    jest.useFakeTimers({ now: T0.getTime(), doNotFake: ['setTimeout', 'clearTimeout'] });
    const { service, providerRepo, intentRepo, psmRows, auditRepo } = buildService();
    await service.pauseWallet(TENANT, OWNER, WALLET, { note: 'first' });
    jest.setSystemTime(T0.getTime() + MANUAL_ACTION_RATE_LIMIT_MS + 1);
    const result = await service.releaseWallet(TENANT, OWNER, WALLET, { note: 'done' });

    expect(result.changed).toBe(true);
    expect(result.action).toBe('release');
    expect(providerRepo.state.rows[0].is_active).toBe(true);
    expect(result.state.state).toBe('running');
    expect(result.state.keys_active).toBe(true);
    expect(psmRows).toHaveLength(2);
    const unpark = psmRows[1] as unknown[];
    expect(unpark[0]).toBe('unpark');
    expect(unpark[1]).toBe(TEST_ACCOUNT);
    expect(String(unpark[3])).toContain(`[${MANUAL_ACTION_RULING}]`);
    expect(String(unpark[3])).not.toContain('[park-reason=');
    const intents = intentRepo.state.rows as unknown as Row[];
    expect(intents.map((r) => r.action)).toEqual(['pause', 'resume']);
    expect((auditRepo.state.rows[1] as unknown as Row).action).toBe('manual.release');
  });

  it('is owner-only: 401 for no user, 403 for a non-owner, nothing written', async () => {
    const { service, providerRepo, intentRepo, auditRepo, psmRows } = buildService();
    await expect(service.pauseWallet(TENANT, null, WALLET, {})).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(service.releaseWallet(TENANT, null, WALLET, {})).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(service.pauseWallet(TENANT, OTHER, WALLET, {})).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(service.releaseWallet(TENANT, OTHER, WALLET, {})).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(providerRepo.state.rows[0].is_active).toBe(true);
    expect(intentRepo.state.rows).toHaveLength(0);
    expect(auditRepo.state.rows).toHaveLength(0);
    expect(psmRows).toHaveLength(0);
  });

  it('rate-limits to one call per wallet per 10 s and answers 429 before writing', async () => {
    jest.useFakeTimers({ now: T0.getTime(), doNotFake: ['setTimeout', 'clearTimeout'] });
    const { service, intentRepo, psmRows, auditRepo } = buildService();
    await service.pauseWallet(TENANT, OWNER, WALLET, {});
    let caught: unknown = null;
    try {
      await service.releaseWallet(TENANT, OWNER, WALLET, {});
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HttpException);
    expect((caught as HttpException).getStatus()).toBe(429);
    expect((caught as { response?: { retry_after_ms?: number } }).response?.retry_after_ms).toBeGreaterThan(0);
    // nothing was written by the refused call
    expect(intentRepo.state.rows).toHaveLength(1);
    expect(psmRows).toHaveLength(1);
    expect(auditRepo.state.rows).toHaveLength(1);
    jest.setSystemTime(T0.getTime() + MANUAL_ACTION_RATE_LIMIT_MS + 1);
    const result = await service.releaseWallet(TENANT, OWNER, WALLET, {});
    expect(result.changed).toBe(true);
  });

  it('refuses with 409 while a drain switch is armed for the account (object and plain line), writing nothing', async () => {
    const { service, providerRepo, intentRepo, auditRepo, psmRows } = buildService();
    process.env.MANIFEST_RET670_RATION_FILE = writeRationFile({
      flag_exists: true,
      active: true,
      sleeping: false,
      line: 'DRAIN ON until 2026-12-05T19:01:11Z (5h windows, curfew 04:30-10:05)',
    });
    let caught: unknown = null;
    try {
      await service.pauseWallet(TENANT, OWNER, WALLET, {});
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConflictException);
    expect(String((caught as Error).message)).toContain('drain switch is on');
    expect(providerRepo.state.rows[0].is_active).toBe(true);
    expect(intentRepo.state.rows).toHaveLength(0);
    expect(auditRepo.state.rows).toHaveLength(0);
    expect(psmRows).toHaveLength(0);

    // the plain-line shape the switch publishes is refused the same way
    process.env.MANIFEST_RET670_RATION_FILE = writeRationFile('DRAIN ASLEEP (curfew) until 10:05Z');
    await expect(service.releaseWallet(TENANT, OWNER, WALLET, {})).rejects.toBeInstanceOf(
      ConflictException,
    );

    // flag_exists:false stays OFF — the call proceeds
    process.env.MANIFEST_RET670_RATION_FILE = writeRationFile({ flag_exists: false, active: false, line: null });
    jest.useFakeTimers({ now: T0.getTime(), doNotFake: ['setTimeout', 'clearTimeout'] });
    const ok = await service.pauseWallet(TENANT, OWNER, WALLET, {});
    expect(ok.changed).toBe(true);
  });

  it('a pause already in effect is a no-op write (no new intent, no psm row) but still audited', async () => {
    jest.useFakeTimers({ now: T0.getTime(), doNotFake: ['setTimeout', 'clearTimeout'] });
    const { service, intentRepo, psmRows, auditRepo, providerRepo } = buildService({
      providerActive: false,
    });
    intentRepo.state.rows.push(
      Object.assign(new WalletOwnerIntent(), {
        account: TEST_ACCOUNT,
        action: 'pause',
        actor: OWNER,
        reason: '',
        created_at: iso(-1000),
      }),
    );
    const result = await service.pauseWallet(TENANT, OWNER, WALLET, { note: 'again' });
    expect(result.changed).toBe(false);
    expect(psmRows).toHaveLength(0);
    expect(intentRepo.state.rows).toHaveLength(1);
    expect(auditRepo.state.rows).toHaveLength(1);
    expect(providerRepo.state.rows[0].is_active).toBe(false);
  });

  describe('HTTP surface (real controller)', () => {
    let app: INestApplication;
    let built: Built;
    let ctx: { tenantId: string | null; userId: string | null };

    beforeEach(async () => {
      jest.useFakeTimers({ now: T0.getTime(), doNotFake: ['setTimeout', 'clearTimeout'] });
      built = buildService();
      ctx = { tenantId: TENANT, userId: OWNER };
      const moduleRef = await Test.createTestingModule({
        controllers: [WalletConsoleController],
        providers: [
          { provide: WalletConsoleService, useValue: built.service },
          { provide: QuotaBoardService, useValue: { board: jest.fn(async () => ({ wallets: [] })) } },
          { provide: BudgetDailyService, useValue: { daily: jest.fn(async () => ({ accounts: [] })) } },
          { provide: PublicQuotaService, useValue: { feed: jest.fn(async () => ({ wallets: {} })) } },
        ],
      }).compile();
      app = moduleRef.createNestApplication();
      app.use((req: { tenantContext?: unknown }, _res: unknown, next: () => void) => {
        req.tenantContext = ctx;
        next();
      });
      await app.init();
    });

    afterEach(async () => {
      await app?.close();
      jest.clearAllMocks();
    });

    it('POST /api/v1/wallets/:id/pause answers 200 with the read-back state', async () => {
      const res = await request(app.getHttpServer()).post(`/api/v1/wallets/${WALLET}/pause`).send({ note: 'x' });
      expect(res.status).toBe(200);
      expect(res.body.action).toBe('pause');
      expect(res.body.changed).toBe(true);
      expect(res.body.state.state).toBe('paused_by_owner');
      expect(res.body.state.keys_active).toBe(false);
    });

    it('answers 401 for a null user and 403 for a member (owner-only)', async () => {
      ctx = { tenantId: TENANT, userId: null };
      const anon = await request(app.getHttpServer()).post(`/api/v1/wallets/${WALLET}/pause`).send({});
      expect(anon.status).toBe(401);
      ctx = { tenantId: TENANT, userId: OTHER };
      const member = await request(app.getHttpServer()).post(`/api/v1/wallets/${WALLET}/release`).send({});
      expect(member.status).toBe(403);
    });

    it('answers 429 on the second call within 10 s', async () => {
      const first = await request(app.getHttpServer()).post(`/api/v1/wallets/${WALLET}/pause`).send({});
      expect(first.status).toBe(200);
      const second = await request(app.getHttpServer()).post(`/api/v1/wallets/${WALLET}/release`).send({});
      expect(second.status).toBe(429);
      expect(second.body.message).toContain('one call per wallet');
    });

    it('answers 409 while the drain switch is armed', async () => {
      process.env.MANIFEST_RET670_RATION_FILE = writeRationFile({
        flag_exists: true,
        active: true,
        line: 'DRAIN ON until 2026-12-05T19:01:11Z',
      });
      const res = await request(app.getHttpServer()).post(`/api/v1/wallets/${WALLET}/pause`).send({});
      expect(res.status).toBe(409);
      expect(res.body.message).toContain('drain switch is on');
    });
  });
});
