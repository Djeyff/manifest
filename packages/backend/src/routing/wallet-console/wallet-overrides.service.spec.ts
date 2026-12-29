import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Wallet } from '../../entities/wallet.entity';
import { DecisionLedgerService } from './decision-ledger.service';
import { WalletConsoleService } from './wallet-console.service';
import {
  WalletOverridesService,
  computeNextCurfewIso,
  normalizeOverrideWalletKey,
} from './wallet-overrides.service';

interface RepoHarness<T> {
  rows: T[];
  find: jest.Mock;
  findOne: jest.Mock;
  save: jest.Mock;
}

function matchesWhere<T extends Record<string, unknown>>(
  row: T,
  where: Record<string, unknown> | undefined,
): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, val]) => row[key] === val);
}

function makeRepo<T extends Record<string, unknown>>(
  initial: T[],
  keyFn: (row: T) => string,
): RepoHarness<T> {
  const rows = [...initial];
  return {
    rows,
    find: jest.fn(async (opts?: { where?: Record<string, unknown> }) =>
      rows.filter((r) => matchesWhere(r, opts?.where)),
    ),
    findOne: jest.fn(async (opts?: { where?: Record<string, unknown> }) => {
      return rows.find((r) => matchesWhere(r, opts?.where)) ?? null;
    }),
    save: jest.fn(async (row: T) => {
      const k = keyFn(row);
      const idx = rows.findIndex((r) => keyFn(r) === k);
      if (idx >= 0) rows[idx] = row;
      else rows.push(row);
      return row;
    }),
  };
}

function buildHarness(opts?: { ownerAllows?: boolean }) {
  const wallets: Wallet[] = [
    Object.assign(new Wallet(), { id: 'w-main', tenant_id: 't-1', name: 'MAIN', color: '#0ea5e9' }),
    Object.assign(new Wallet(), { id: 'w-mm', tenant_id: 't-1', name: 'MM', color: '#f59e0b' }),
  ];
  const walletRepo = makeRepo(wallets as unknown as Record<string, unknown>[], (r) => String(r.id));
  const overrideRepo = makeRepo(
    [] as Record<string, unknown>[],
    (r) => `${String(r.wallet_id)}:${String(r.switch_key)}`,
  );
  const auditRepo = makeRepo([] as Record<string, unknown>[], (r) => String(r.id));

  const consoleSvc = {
    assertOwner: jest.fn(async () => {
      if (opts?.ownerAllows === false) {
        throw new ForbiddenException('Only the tenant owner may access the wallet console');
      }
    }),
  } as unknown as WalletConsoleService;

  let rulingSeq = 0;
  const ledger = {
    mint: jest.fn(async () => {
      rulingSeq += 1;
      return {
        id: `D-2026-12-11-${String(rulingSeq).padStart(2, '0')}`,
        minted_at: '2026-12-11T03:00:00.000Z',
        persisted: true,
      };
    }),
  } as unknown as DecisionLedgerService;

  const service = new WalletOverridesService(
    consoleSvc,
    ledger,
    walletRepo as never,
    overrideRepo as never,
    auditRepo as never,
  );

  return { service, consoleSvc, ledger, walletRepo, overrideRepo, auditRepo };
}

describe('computeNextCurfewIso', () => {
  it('returns same UTC day 04:30Z when before 04:30Z (00:30 SDQ)', () => {
    expect(computeNextCurfewIso(new Date('2026-12-11T03:00:00.000Z'))).toBe(
      '2026-12-11T04:30:00.000Z',
    );
  });

  it('rolls over to next UTC day 04:30Z when at or past 04:30Z', () => {
    expect(computeNextCurfewIso(new Date('2026-12-11T04:30:00.000Z'))).toBe(
      '2026-12-12T04:30:00.000Z',
    );
    expect(computeNextCurfewIso(new Date('2026-12-11T15:00:00.000Z'))).toBe(
      '2026-12-12T04:30:00.000Z',
    );
  });
});

describe('WalletOverridesService (RET-1069)', () => {
  it('enforces owner-only access on list, set, and undo', async () => {
    const { service } = buildHarness({ ownerAllows: false });
    await expect(service.listOverrides('t-1', 'non-owner')).rejects.toThrow(ForbiddenException);
    await expect(
      service.setOverride('t-1', 'non-owner', 'w-main', 'exempt_curfew', { enabled: true }),
    ).rejects.toThrow(ForbiddenException);
    await expect(service.undoOverride('t-1', 'non-owner', 'audit-1')).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('lists all 4 switches per wallet defaulted OFF and active_count=0 initially', async () => {
    const { service } = buildHarness();
    const res = await service.listOverrides('t-1', 'owner-1', new Date('2026-12-11T03:00:00.000Z'));
    expect(res.active_count).toBe(0);
    expect(res.active).toEqual([]);
    expect(res.active_overrides).toEqual({});
    expect(res.wallets).toHaveLength(2);
    expect(Object.keys(res.wallets[0].switches)).toEqual([
      'exempt_curfew',
      'exempt_daily_quota',
      'ignore_5h_pace',
      'bypass_peak_hours',
    ]);
    expect(res.wallets[0].switches.exempt_curfew.enabled).toBe(false);
    expect(res.wallets[0].switches.bypass_peak_hours.enabled).toBe(false);
  });

  it('sets an override with next_curfew expiry, writes audit + ruling, and returns undo_token', async () => {
    const { service, auditRepo, ledger } = buildHarness();
    const now = new Date('2026-12-11T03:00:00.000Z');
    const res = await service.setOverride(
      't-1',
      'owner-1',
      'w-mm',
      'exempt_curfew',
      { enabled: true, expiry_mode: 'next_curfew', reason: 'Drain MiniMax tonight' },
      now,
    );

    expect(res.changed).toBe(true);
    expect(res.override.enabled).toBe(true);
    expect(res.override.expiry_mode).toBe('next_curfew');
    expect(res.override.expires_at).toBe('2026-12-11T04:30:00.000Z');
    expect(res.override.reason).toBe('Drain MiniMax tonight');
    expect(res.previous.enabled).toBe(false);
    expect(res.audit_id).toBeTruthy();
    expect(res.undo_token).toBe(res.audit_id);
    expect(res.ruling?.id).toBe('D-2026-12-11-01');
    expect(auditRepo.rows).toHaveLength(1);
    expect(ledger.mint as jest.Mock).toHaveBeenCalledTimes(1);

    // Identical write is a no-op (no duplicate audit or ruling).
    const noop = await service.setOverride(
      't-1',
      'owner-1',
      'w-mm',
      'exempt_curfew',
      { enabled: true, expiry_mode: 'next_curfew', reason: 'Drain MiniMax tonight' },
      now,
    );
    expect(noop.changed).toBe(false);
    expect(noop.audit_id).toBeNull();
    expect(noop.undo_token).toBeNull();
    expect(auditRepo.rows).toHaveLength(1);
  });

  it('fails closed on expired overrides when listed past expires_at', async () => {
    const { service } = buildHarness();
    await service.setOverride(
      't-1',
      'owner-1',
      'w-mm',
      'exempt_daily_quota',
      {
        enabled: true,
        expiry_mode: 'until_timestamp',
        expires_at: '2026-12-11T04:00:00.000Z',
      },
      new Date('2026-12-11T03:00:00.000Z'),
    );

    const beforeExpiry = await service.listOverrides(
      't-1',
      'owner-1',
      new Date('2026-12-11T03:30:00.000Z'),
    );
    expect(beforeExpiry.active_count).toBe(1);
    expect(beforeExpiry.active[0].switch_key).toBe('exempt_daily_quota');
    expect(beforeExpiry.active[0].last_audit_id).toBeTruthy();

    const afterExpiry = await service.listOverrides(
      't-1',
      'owner-1',
      new Date('2026-12-11T04:00:01.000Z'),
    );
    expect(afterExpiry.active_count).toBe(0);
    const mmGroup = afterExpiry.wallets.find((w) => w.wallet_id === 'w-mm')!;
    expect(mmGroup.switches.exempt_daily_quota.enabled).toBe(false);
    expect(mmGroup.switches.exempt_daily_quota.expired).toBe(true);
  });

  it('supports idempotent 1-click Undo restoring the previous snapshot', async () => {
    const { service, auditRepo } = buildHarness();
    const t0 = new Date('2026-12-11T03:00:00.000Z');
    const setRes = await service.setOverride(
      't-1',
      'owner-1',
      'w-main',
      'ignore_5h_pace',
      { enabled: true, expiry_mode: 'manual', reason: 'Urgent sprint' },
      t0,
    );

    const undo1 = await service.undoOverride(
      't-1',
      'owner-1',
      setRes.undo_token!,
      new Date('2026-12-11T03:01:00.000Z'),
    );
    expect(undo1.reverted).toBe(true);
    expect(undo1.already_reverted).toBe(false);
    expect(undo1.override.enabled).toBe(false);
    expect(undo1.ruling?.id).toBe('D-2026-12-11-02');
    expect(auditRepo.rows).toHaveLength(2);

    // Calling Undo a second time on the same auditId is idempotent.
    const undo2 = await service.undoOverride(
      't-1',
      'owner-1',
      setRes.undo_token!,
      new Date('2026-12-11T03:02:00.000Z'),
    );
    expect(undo2.reverted).toBe(false);
    expect(undo2.already_reverted).toBe(true);
    expect(undo2.audit_id).toBeNull();
    expect(auditRepo.rows).toHaveLength(2);
  });

  it('validates switch keys, expiry modes, past timestamps, horizon, and missing wallets/audits', async () => {
    const { service } = buildHarness();
    const now = new Date('2026-12-11T03:00:00.000Z');

    await expect(
      service.setOverride('t-1', 'owner-1', 'w-main', 'bogus_switch', { enabled: true }, now),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.setOverride('t-1', 'owner-1', 'w-main', 'exempt_curfew', { enabled: 'yes' }, now),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.setOverride(
        't-1',
        'owner-1',
        'w-main',
        'exempt_curfew',
        { enabled: true, expiry_mode: 'until_timestamp', expires_at: '2026-12-11T02:00:00.000Z' },
        now,
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.setOverride(
        't-1',
        'owner-1',
        'w-main',
        'exempt_curfew',
        { enabled: true, expiry_mode: 'until_timestamp', expires_at: '2027-06-01T00:00:00.000Z' },
        now,
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.setOverride(
        't-1',
        'owner-1',
        'missing-wallet',
        'exempt_curfew',
        { enabled: true },
        now,
      ),
    ).rejects.toThrow(NotFoundException);

    await expect(
      service.undoOverride('t-1', 'owner-1', '00000000-0000-0000-0000-000000000000', now),
    ).rejects.toThrow(NotFoundException);
  });

  it('persists bypass_peak_hours, exposes overrides.active_overrides.alibaba.bypass_peak_hours, and fails closed on expiry (RET-1448)', async () => {
    const { service, walletRepo } = buildHarness();
    walletRepo.rows.push(
      Object.assign(new Wallet(), {
        id: 'w-alibaba',
        tenant_id: 't-1',
        name: 'ALIBABA',
        color: '#f97316',
      }) as unknown as Record<string, unknown>,
    );

    const setRes = await service.setOverride(
      't-1',
      'owner-1',
      'w-alibaba',
      'bypass_peak_hours',
      {
        enabled: true,
        expiry_mode: 'until_timestamp',
        expires_at: '2026-12-11T14:00:00.000Z',
        reason: 'Peak window sprint (20:00–10:00 AST)',
      },
      new Date('2026-12-11T03:00:00.000Z'),
    );
    expect(setRes.changed).toBe(true);
    expect(setRes.override.switch_key).toBe('bypass_peak_hours');
    expect(setRes.override.enabled).toBe(true);
    expect(setRes.undo_token).toBeTruthy();

    const beforeExpiry = await service.listOverrides(
      't-1',
      'owner-1',
      new Date('2026-12-11T10:00:00.000Z'),
    );
    expect(beforeExpiry.active_count).toBe(1);
    expect(beforeExpiry.active_overrides.alibaba?.bypass_peak_hours?.enabled).toBe(true);
    expect(beforeExpiry.active_overrides.alibaba?.bypass_peak_hours?.expires_at).toBe(
      '2026-12-11T14:00:00.000Z',
    );

    const afterExpiry = await service.listOverrides(
      't-1',
      'owner-1',
      new Date('2026-12-11T14:00:01.000Z'),
    );
    expect(afterExpiry.active_count).toBe(0);
    expect(afterExpiry.active_overrides.alibaba?.bypass_peak_hours).toBeUndefined();
    const aliGroup = afterExpiry.wallets.find((w) => w.wallet_id === 'w-alibaba')!;
    expect(aliGroup.switches.bypass_peak_hours.enabled).toBe(false);
    expect(aliGroup.switches.bypass_peak_hours.expired).toBe(true);
  });

  it('normalizes decorated DB wallet names into canonical family keys in active_overrides (RET-1448 P1-1)', async () => {
    expect(normalizeOverrideWalletKey('ALIBABA (Qwen)')).toBe('alibaba');
    expect(normalizeOverrideWalletKey('ALIBABA (Qwen Personal Pro)')).toBe('alibaba');
    expect(normalizeOverrideWalletKey('ALIBABA · Monthly')).toBe('alibaba');
    expect(normalizeOverrideWalletKey('CODEX (OpenAI Pro 100)')).toBe('openai');
    expect(normalizeOverrideWalletKey('MM (MiniMax)')).toBe('minimax');
    expect(normalizeOverrideWalletKey(null, 'w-alibaba')).toBe('alibaba');
    expect(normalizeOverrideWalletKey('', 'w-openai')).toBe('openai');

    const { service, walletRepo } = buildHarness();
    walletRepo.rows.push(
      Object.assign(new Wallet(), {
        id: 'w-alibaba',
        tenant_id: 't-1',
        name: 'ALIBABA (Qwen Personal Pro)',
        color: '#f97316',
      }) as unknown as Record<string, unknown>,
      Object.assign(new Wallet(), {
        id: 'w-codex',
        tenant_id: 't-1',
        name: 'CODEX (OpenAI Pro 100)',
        color: '#10b981',
      }) as unknown as Record<string, unknown>,
    );

    const now = new Date('2026-12-29T12:00:00.000Z');
    await service.setOverride(
      't-1',
      'owner-1',
      'w-alibaba',
      'bypass_peak_hours',
      { enabled: true, expiry_mode: 'manual' },
      now,
    );
    await service.setOverride(
      't-1',
      'owner-1',
      'w-codex',
      'exempt_daily_quota',
      { enabled: true, expiry_mode: 'manual' },
      now,
    );

    const listed = await service.listOverrides('t-1', 'owner-1', now);
    expect(listed.active_overrides.alibaba?.bypass_peak_hours?.enabled).toBe(true);
    expect(listed.active_overrides.openai?.exempt_daily_quota?.enabled).toBe(true);
  });
});
