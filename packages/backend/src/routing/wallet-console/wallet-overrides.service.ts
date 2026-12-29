import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { Wallet } from '../../entities/wallet.entity';
import {
  WALLET_OVERRIDE_EXPIRY_MODES,
  WALLET_OVERRIDE_SWITCHES,
  WalletOverride,
  WalletOverrideAudit,
  WalletOverrideExpiryMode,
  WalletOverrideSwitchKey,
} from '../../entities/wallet-override.entity';
import { DecisionLedgerService, MintedRuling } from './decision-ledger.service';
import { WalletConsoleService, epochMs } from './wallet-console.service';

export const OVERRIDE_REASON_MAX = 500;
/** Maximum future horizon for a custom `until_timestamp` override (30 days). */
export const OVERRIDE_MAX_HORIZON_MS = 30 * 24 * 60 * 60 * 1000;
/** Overnight curfew start in UTC: 00:30 America/Santo_Domingo (AST = UTC-4, no DST) = 04:30 UTC. */
export const CURFEW_START_HOUR_UTC = 4;
export const CURFEW_START_MINUTE_UTC = 30;

export interface WalletOverrideSnapshot {
  enabled: boolean;
  expiry_mode: WalletOverrideExpiryMode;
  expires_at: string | null;
  reason: string;
}

export interface WalletOverrideView {
  wallet_id: string;
  wallet_name: string;
  switch_key: WalletOverrideSwitchKey;
  /** True only when enabled AND not expired (fail-closed). */
  enabled: boolean;
  /** Stored toggle state prior to expiry check. */
  raw_enabled: boolean;
  /** True when the stored switch was enabled but its expiry has already passed. */
  expired: boolean;
  expiry_mode: WalletOverrideExpiryMode;
  expires_at: string | null;
  reason: string;
  updated_at: string | null;
  updated_by_user_id: string | null;
  ruling_id: string | null;
  /** Latest audit row id for this switch so the Active-Overrides Banner supports 1-click Undo. */
  last_audit_id: string | null;
}

export interface WalletOverridesGroup {
  wallet_id: string;
  wallet_name: string;
  switches: Record<WalletOverrideSwitchKey, WalletOverrideView>;
}

export interface WalletOverridesListResult {
  wallets: WalletOverridesGroup[];
  active: WalletOverrideView[];
  /**
   * Active overrides indexed by lowercased wallet name → switch key (RET-1448).
   * Example: `overrides.active_overrides.alibaba?.bypass_peak_hours`.
   * Only non-expired, enabled switches appear here (fail-closed).
   */
  active_overrides: Record<string, Partial<Record<WalletOverrideSwitchKey, WalletOverrideView>>>;
  active_count: number;
  published_at: string;
}

export interface SetWalletOverrideInput {
  enabled?: unknown;
  expiry_mode?: unknown;
  expires_at?: unknown;
  reason?: unknown;
}

export interface SetWalletOverrideResult {
  override: WalletOverrideView;
  previous: WalletOverrideSnapshot;
  changed: boolean;
  audit_id: string | null;
  /** Same as `audit_id` when a change was persisted; pass to POST /overrides/undo/:auditId. */
  undo_token: string | null;
  ruling: MintedRuling | null;
}

export interface UndoWalletOverrideResult {
  reverted: boolean;
  already_reverted: boolean;
  reverted_audit_id: string;
  override: WalletOverrideView;
  audit_id: string | null;
  ruling: MintedRuling | null;
}

/**
 * Pure helper: compute the next overnight curfew start (`00:30 America/Santo_Domingo`
 * = `04:30:00.000Z`, since AST has no DST) strictly after `now`.
 */
export function computeNextCurfewIso(now: Date = new Date()): string {
  const candidate = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      CURFEW_START_HOUR_UTC,
      CURFEW_START_MINUTE_UTC,
      0,
      0,
    ),
  );
  if (candidate.getTime() <= now.getTime()) {
    candidate.setUTCDate(candidate.getUTCDate() + 1);
  }
  return candidate.toISOString();
}

export function isValidSwitchKey(value: unknown): value is WalletOverrideSwitchKey {
  return (
    typeof value === 'string' && (WALLET_OVERRIDE_SWITCHES as readonly string[]).includes(value)
  );
}

export function isValidExpiryMode(value: unknown): value is WalletOverrideExpiryMode {
  return (
    typeof value === 'string' && (WALLET_OVERRIDE_EXPIRY_MODES as readonly string[]).includes(value)
  );
}

/**
 * Normalize a decorated DB wallet display name (e.g. `"ALIBABA (Qwen Personal Pro)"`,
 * `"CODEX (OpenAI Pro 100)"`, `"MM (MiniMax)"`, `"ALIBABA · Monthly"`) into its
 * canonical lowercase family key (`"alibaba"`, `"openai"`, `"minimax"`, etc.)
 * with null-safe fallback to `walletId` (stripping any `w-` prefix).
 */
export function normalizeOverrideWalletKey(
  walletName?: string | null,
  walletId?: string | null,
): string {
  const cleaned = (walletName ?? '')
    .replace(/·.*$/, '')
    .replace(/\([^)]*\)/g, '')
    .trim()
    .toLowerCase();
  const base = cleaned || (walletId ?? '').trim().replace(/^w-/i, '').toLowerCase();
  if (!base) return '';
  if (/^(alibaba|qwen|dashscope)\b/.test(base)) return 'alibaba';
  if (/^(openai|codex|chatgpt)\b/.test(base)) return 'openai';
  if (/^(minimax|mm)\b/.test(base)) return 'minimax';
  return base;
}

function normalizeIso(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) return null;
    return new Date(ms).toISOString();
  }
  return null;
}

function snapshotOf(row: WalletOverride | null): WalletOverrideSnapshot {
  if (!row) {
    return {
      enabled: false,
      expiry_mode: 'manual',
      expires_at: null,
      reason: '',
    };
  }
  const mode: WalletOverrideExpiryMode = isValidExpiryMode(row.expiry_mode)
    ? row.expiry_mode
    : 'manual';
  return {
    enabled: Boolean(row.enabled),
    expiry_mode: mode,
    expires_at: normalizeIso(row.expires_at),
    reason: typeof row.reason === 'string' ? row.reason : '',
  };
}

function snapshotsEqual(a: WalletOverrideSnapshot, b: WalletOverrideSnapshot): boolean {
  return (
    a.enabled === b.enabled &&
    a.expiry_mode === b.expiry_mode &&
    a.expires_at === b.expires_at &&
    a.reason === b.reason
  );
}

function toView(
  walletId: string,
  walletName: string,
  switchKey: WalletOverrideSwitchKey,
  row: WalletOverride | null,
  nowMs: number,
  lastAuditId: string | null,
): WalletOverrideView {
  const snap = snapshotOf(row);
  const expMs = snap.expires_at ? Date.parse(snap.expires_at) : null;
  const expired = snap.enabled && expMs !== null && (!Number.isFinite(expMs) || expMs <= nowMs);
  const active = snap.enabled && !expired;
  return {
    wallet_id: walletId,
    wallet_name: walletName,
    switch_key: switchKey,
    enabled: active,
    raw_enabled: snap.enabled,
    expired,
    expiry_mode: active ? snap.expiry_mode : 'manual',
    expires_at: active ? snap.expires_at : null,
    reason: active ? snap.reason : '',
    updated_at: row ? normalizeIso(row.updated_at) : null,
    updated_by_user_id: row?.updated_by_user_id ?? null,
    ruling_id: row?.ruling_id ?? null,
    last_audit_id: active ? lastAuditId : null,
  };
}

/**
 * Cockpit override switches service (RET-1069).
 *
 * Owner-only, fail-closed on expiry, append-only audited with decisions-ledger
 * ruling auto-mint and idempotent 1-click Undo.
 */
@Injectable()
export class WalletOverridesService {
  constructor(
    private readonly console: WalletConsoleService,
    private readonly ledger: DecisionLedgerService,
    @InjectRepository(Wallet)
    private readonly walletRepo: Repository<Wallet>,
    @InjectRepository(WalletOverride)
    private readonly overrideRepo: Repository<WalletOverride>,
    @InjectRepository(WalletOverrideAudit)
    private readonly auditRepo: Repository<WalletOverrideAudit>,
  ) {}

  /**
   * List all per-wallet override switches for the tenant plus the flat `active`
   * list powering the Active-Overrides Banner and host publisher (RET-1072).
   */
  async listOverrides(
    tenantId: string,
    userId: string | null,
    now: Date = new Date(),
  ): Promise<WalletOverridesListResult> {
    await this.console.assertOwner(tenantId, userId);
    const nowMs = now.getTime();
    const wallets = await this.walletRepo.find({
      where: { tenant_id: tenantId },
      order: { name: 'ASC' },
    });
    const rows = await this.overrideRepo.find({ where: { tenant_id: tenantId } });
    const audits = await this.auditRepo.find({
      where: { tenant_id: tenantId },
      order: { created_at: 'DESC' },
      take: 200,
    });

    const rowMap = new Map<string, WalletOverride>();
    for (const row of rows) {
      rowMap.set(`${row.wallet_id}:${row.switch_key}`, row);
    }

    const revertedIds = new Set<string>();
    for (const audit of audits) {
      if (audit.action === 'override.undo' && audit.reverted_audit_id) {
        revertedIds.add(audit.reverted_audit_id);
      }
    }

    // Track newest unreverted `override.set` audit id per (wallet_id, switch_key).
    const latestSetAudit = new Map<string, string>();
    const sortedAudits = [...audits].sort(
      (a, b) => (epochMs(b.created_at) || 0) - (epochMs(a.created_at) || 0),
    );
    for (const audit of sortedAudits) {
      const key = `${audit.wallet_id}:${audit.switch_key}`;
      if (latestSetAudit.has(key)) continue;
      if (audit.action === 'override.set' && !revertedIds.has(audit.id)) {
        latestSetAudit.set(key, audit.id);
      }
    }

    const active: WalletOverrideView[] = [];
    const activeOverrides: Record<
      string,
      Partial<Record<WalletOverrideSwitchKey, WalletOverrideView>>
    > = {};
    const groups: WalletOverridesGroup[] = wallets.map((wallet) => {
      const switches = {} as Record<WalletOverrideSwitchKey, WalletOverrideView>;
      const walletKey = normalizeOverrideWalletKey(wallet.name, wallet.id);
      for (const switchKey of WALLET_OVERRIDE_SWITCHES) {
        const mapKey = `${wallet.id}:${switchKey}`;
        const view = toView(
          wallet.id,
          wallet.name,
          switchKey,
          rowMap.get(mapKey) ?? null,
          nowMs,
          latestSetAudit.get(mapKey) ?? null,
        );
        switches[switchKey] = view;
        if (view.enabled) {
          active.push(view);
          if (walletKey) {
            activeOverrides[walletKey] ??= {};
            activeOverrides[walletKey][switchKey] = view;
          }
        }
      }
      return {
        wallet_id: wallet.id,
        wallet_name: wallet.name,
        switches,
      };
    });

    return {
      wallets: groups,
      active,
      active_overrides: activeOverrides,
      active_count: active.length,
      published_at: now.toISOString(),
    };
  }

  /**
   * Set one override switch for one wallet (`PUT /api/v1/wallets/:id/overrides/:switchKey`).
   */
  async setOverride(
    tenantId: string,
    userId: string | null,
    walletId: string,
    switchKeyRaw: string,
    input: SetWalletOverrideInput,
    now: Date = new Date(),
  ): Promise<SetWalletOverrideResult> {
    await this.console.assertOwner(tenantId, userId);

    if (!isValidSwitchKey(switchKeyRaw)) {
      throw new BadRequestException(
        `Unknown override switch "${switchKeyRaw}". Allowed: ${WALLET_OVERRIDE_SWITCHES.join(', ')}.`,
      );
    }
    const switchKey: WalletOverrideSwitchKey = switchKeyRaw;

    if (typeof input.enabled !== 'boolean') {
      throw new BadRequestException('enabled must be a boolean.');
    }
    const enabled = input.enabled;

    let reason = '';
    if (input.reason !== undefined && input.reason !== null) {
      if (typeof input.reason !== 'string') {
        throw new BadRequestException('reason must be a string.');
      }
      reason = input.reason.trim();
      if (reason.length > OVERRIDE_REASON_MAX) {
        throw new BadRequestException(`reason must be at most ${OVERRIDE_REASON_MAX} characters.`);
      }
    }

    const wallet = await this.walletRepo.findOne({ where: { id: walletId, tenant_id: tenantId } });
    if (!wallet) {
      throw new NotFoundException('Wallet not found');
    }

    const nowMs = now.getTime();
    let expiryMode: WalletOverrideExpiryMode = 'manual';
    let expiresAt: string | null = null;

    if (enabled) {
      if (input.expiry_mode !== undefined && input.expiry_mode !== null) {
        if (!isValidExpiryMode(input.expiry_mode)) {
          throw new BadRequestException(
            `Unknown expiry_mode "${String(input.expiry_mode)}". Allowed: ${WALLET_OVERRIDE_EXPIRY_MODES.join(', ')}.`,
          );
        }
        expiryMode = input.expiry_mode;
      }

      if (expiryMode === 'next_curfew') {
        expiresAt = computeNextCurfewIso(now);
      } else if (expiryMode === 'until_timestamp') {
        if (typeof input.expires_at !== 'string' || !input.expires_at.trim()) {
          throw new BadRequestException(
            'expires_at (ISO-8601 timestamp) is required when expiry_mode is until_timestamp.',
          );
        }
        const parsedMs = Date.parse(input.expires_at);
        if (!Number.isFinite(parsedMs)) {
          throw new BadRequestException('expires_at must be a valid ISO-8601 timestamp.');
        }
        if (parsedMs <= nowMs) {
          throw new BadRequestException('expires_at must be in the future.');
        }
        if (parsedMs - nowMs > OVERRIDE_MAX_HORIZON_MS) {
          throw new BadRequestException('expires_at cannot be more than 30 days in the future.');
        }
        expiresAt = new Date(parsedMs).toISOString();
      } else {
        // manual
        if (
          input.expires_at !== undefined &&
          input.expires_at !== null &&
          input.expires_at !== ''
        ) {
          throw new BadRequestException(
            'expires_at must be null when expiry_mode is manual (use until_timestamp for custom expiry).',
          );
        }
        expiresAt = null;
      }
    }

    const existing = await this.overrideRepo.findOne({
      where: { wallet_id: wallet.id, switch_key: switchKey },
    });
    const prevRaw = snapshotOf(existing);
    // Treat an already-expired stored row as effectively OFF for before-snapshot & diffing.
    const prevExpired =
      prevRaw.enabled && prevRaw.expires_at !== null && Date.parse(prevRaw.expires_at) <= nowMs;
    const previous: WalletOverrideSnapshot = prevExpired
      ? { enabled: false, expiry_mode: 'manual', expires_at: null, reason: '' }
      : prevRaw;

    const nextSnapshot: WalletOverrideSnapshot = {
      enabled,
      expiry_mode: expiryMode,
      expires_at: expiresAt,
      reason: enabled ? reason : '',
    };

    if (snapshotsEqual(previous, nextSnapshot) && !prevExpired) {
      return {
        override: toView(wallet.id, wallet.name, switchKey, existing, nowMs, null),
        previous,
        changed: false,
        audit_id: null,
        undo_token: null,
        ruling: null,
      };
    }

    const summary = enabled
      ? `${wallet.name}: ${switchKey} ON (${expiryMode}${expiresAt ? ` until ${expiresAt}` : ''})${reason ? ` — ${reason}` : ''}`
      : `${wallet.name}: ${switchKey} OFF${reason ? ` — ${reason}` : ''}`;

    const ruling = await this.ledger.mint({
      tenant_id: tenantId,
      wallet_id: wallet.id,
      actor_user_id: userId,
      action: 'override.set',
      summary,
      before: { switch_key: switchKey, ...previous },
      after: { switch_key: switchKey, ...nextSnapshot },
    });

    const nowIso = now.toISOString();
    const row = Object.assign(existing ?? new WalletOverride(), {
      wallet_id: wallet.id,
      switch_key: switchKey,
      tenant_id: tenantId,
      wallet_name: wallet.name,
      enabled: nextSnapshot.enabled,
      expiry_mode: nextSnapshot.expiry_mode,
      expires_at: nextSnapshot.expires_at,
      reason: nextSnapshot.reason,
      updated_by_user_id: userId,
      ruling_id: ruling.id,
      updated_at: nowIso,
    });
    await this.overrideRepo.save(row);

    const auditId = randomUUID();
    const audit = Object.assign(new WalletOverrideAudit(), {
      id: auditId,
      wallet_id: wallet.id,
      tenant_id: tenantId,
      switch_key: switchKey,
      actor_user_id: userId,
      action: 'override.set',
      before: { ...previous },
      after: { ...nextSnapshot },
      reverted_audit_id: null,
      ruling_id: ruling.id,
      created_at: nowIso,
    });
    await this.auditRepo.save(audit);

    return {
      override: toView(wallet.id, wallet.name, switchKey, row, nowMs, auditId),
      previous,
      changed: true,
      audit_id: auditId,
      undo_token: auditId,
      ruling,
    };
  }

  /**
   * Idempotent 1-click Undo of a prior override change
   * (`POST /api/v1/wallet-console/overrides/undo/:auditId`).
   */
  async undoOverride(
    tenantId: string,
    userId: string | null,
    targetAuditId: string,
    now: Date = new Date(),
  ): Promise<UndoWalletOverrideResult> {
    await this.console.assertOwner(tenantId, userId);

    const target = await this.auditRepo.findOne({
      where: { id: targetAuditId, tenant_id: tenantId },
    });
    if (!target) {
      throw new NotFoundException('Override audit entry not found');
    }
    if (!isValidSwitchKey(target.switch_key)) {
      throw new BadRequestException(`Invalid switch key in audit row: ${target.switch_key}`);
    }
    const switchKey: WalletOverrideSwitchKey = target.switch_key;

    const wallet = await this.walletRepo.findOne({
      where: { id: target.wallet_id, tenant_id: tenantId },
    });
    if (!wallet) {
      throw new NotFoundException('Wallet not found');
    }

    const nowMs = now.getTime();
    const existing = await this.overrideRepo.findOne({
      where: { wallet_id: wallet.id, switch_key: switchKey },
    });

    // Idempotency guard: if this audit id was already undone, return cleanly without re-writing.
    const priorUndo = await this.auditRepo.findOne({
      where: { tenant_id: tenantId, action: 'override.undo', reverted_audit_id: target.id },
    });
    if (priorUndo) {
      return {
        reverted: false,
        already_reverted: true,
        reverted_audit_id: target.id,
        override: toView(wallet.id, wallet.name, switchKey, existing, nowMs, null),
        audit_id: null,
        ruling: null,
      };
    }

    const beforeObj = (target.before ?? {}) as Record<string, unknown>;
    const restoredMode: WalletOverrideExpiryMode = isValidExpiryMode(beforeObj.expiry_mode)
      ? beforeObj.expiry_mode
      : 'manual';
    const restored: WalletOverrideSnapshot = {
      enabled: Boolean(beforeObj.enabled),
      expiry_mode: Boolean(beforeObj.enabled) ? restoredMode : 'manual',
      expires_at: Boolean(beforeObj.enabled) ? normalizeIso(beforeObj.expires_at) : null,
      reason:
        Boolean(beforeObj.enabled) && typeof beforeObj.reason === 'string' ? beforeObj.reason : '',
    };

    const currentBeforeUndo = snapshotOf(existing);
    const ruling = await this.ledger.mint({
      tenant_id: tenantId,
      wallet_id: wallet.id,
      actor_user_id: userId,
      action: 'override.undo',
      summary: `${wallet.name}: undo ${switchKey} (reverted audit ${target.id}) -> ${restored.enabled ? 'ON' : 'OFF'}`,
      before: { switch_key: switchKey, ...currentBeforeUndo },
      after: { switch_key: switchKey, ...restored },
    });

    const nowIso = now.toISOString();
    const row = Object.assign(existing ?? new WalletOverride(), {
      wallet_id: wallet.id,
      switch_key: switchKey,
      tenant_id: tenantId,
      wallet_name: wallet.name,
      enabled: restored.enabled,
      expiry_mode: restored.expiry_mode,
      expires_at: restored.expires_at,
      reason: restored.reason,
      updated_by_user_id: userId,
      ruling_id: ruling.id,
      updated_at: nowIso,
    });
    await this.overrideRepo.save(row);

    const undoAuditId = randomUUID();
    const audit = Object.assign(new WalletOverrideAudit(), {
      id: undoAuditId,
      wallet_id: wallet.id,
      tenant_id: tenantId,
      switch_key: switchKey,
      actor_user_id: userId,
      action: 'override.undo',
      before: { ...currentBeforeUndo },
      after: { ...restored },
      reverted_audit_id: target.id,
      ruling_id: ruling.id,
      created_at: nowIso,
    });
    await this.auditRepo.save(audit);

    return {
      reverted: true,
      already_reverted: false,
      reverted_audit_id: target.id,
      override: toView(wallet.id, wallet.name, switchKey, row, nowMs, null),
      audit_id: undoAuditId,
      ruling,
    };
  }
}
