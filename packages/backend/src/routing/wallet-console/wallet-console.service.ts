import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { Tenant } from '../../entities/tenant.entity';
import { Wallet, WalletMember } from '../../entities/wallet.entity';
import {
  WalletDailyLines,
  WalletSettings,
  WalletSettingsAudit,
} from '../../entities/wallet-settings.entity';
import { TenantProvider } from '../../entities/tenant-provider.entity';
import { WalletOwnerIntent } from '../../entities/wallet-owner-intent.entity';
import { DecisionLedgerService, MintedRuling } from './decision-ledger.service';
import { readRationState } from './ration-state';

/**
 * Wallet settings service (RET-720 scope a → D-2026-11-22-11/-13).
 *
 * Owner-only surface: every read and write asserts that the authenticated
 * user owns the tenant (`tenants.owner_user_id`). The console is an
 * internal owner surface — no tenant member may steer a money line.
 *
 * Every change writes an audit row AND auto-mints a decisions-ledger ruling
 * (RET-719 doctrine: a UI action is doctrine, zero drift).
 */

/** One wallet→key binding: which registered key serves this wallet per room. */
export interface WalletKeyBinding {
  /** Room the key serves (RCR / CCR / …), derived from the key label. */
  room: string;
  /** The registered provider key (`tenant_providers.id`). */
  tenant_provider_id: string;
  /** Key label, e.g. "RCR" — display only. */
  label: string;
  /** Provider of the key, e.g. "zai" — display only. */
  provider: string;
}

/** A registered key of the tenant that a wallet can be bound to. */
export interface ProviderKeyView {
  id: string;
  label: string;
  provider: string;
  /** Room the key serves (RCR / CCR / OTHER). */
  room: string;
  /** Wallet the key currently belongs to, when it is bound to one. */
  bound_wallet_id: string | null;
}

export interface WalletSettingsView {
  wallet_id: string;
  tenant_id: string;
  drain_day_enabled: boolean;
  priority: number;
  parked: boolean;
  kill_switch_fallback: boolean;
  daily_lines: WalletDailyLines | null;
  /** Owner reserve (% of the weekly pool); null = the governor's own reserve. */
  reserve_pct: number | null;
  /** Rollover on/off. */
  rollover_enabled: boolean;
  /** Cross-class pause rule on/off. */
  cross_class_pause: boolean;
  /** The wallet's key bindings (one per room). */
  key_bindings: WalletKeyBinding[];
  updated_at: string;
  updated_by_user_id: string | null;
}

export interface UpdateWalletSettingsInput {
  drain_day_enabled?: boolean;
  priority?: number;
  parked?: boolean;
  kill_switch_fallback?: boolean;
  daily_lines?: WalletDailyLines | null;
  reserve_pct?: number | null;
  rollover_enabled?: boolean;
  cross_class_pause?: boolean;
  /** The wallet's key bindings (one per room). */
  key_bindings?: Array<{ room: string; tenant_provider_id: string }>;
}

export interface WalletSettingsUpdateResult {
  settings: WalletSettingsView;
  /** False when the payload matched the current state (no audit row, no ruling). */
  changed: boolean;
  audit_id: string | null;
  ruling: MintedRuling | null;
}

/** The intent actions this surface accepts (RET-776-B contract: exactly these two). */
export const WALLET_INTENT_ACTIONS = ['pause', 'resume'] as const;
export type WalletIntentAction = (typeof WALLET_INTENT_ACTIONS)[number];

/** Owner free-text reason cap (RET-776-B D2). */
export const WALLET_INTENT_REASON_MAX = 500;

/** The runtime state a wallet reports (RET-776-B D4). */
export type WalletRuntimeState = 'running' | 'paused_by_owner' | 'parked_by_governor';

/**
 * Wallet state view (RET-776-B D4). The quota numbers are NOT computed here:
 * the CONTROLLER merges them from PublicQuotaService.feed() — a service-only
 * read serves them as null + stale, so line math can never fork from the feed.
 */
export interface WalletStateView {
  wallet_id: string;
  name: string;
  state: WalletRuntimeState;
  daily_left_pct: number | null;
  weekly_left_pct: number | null;
  read_at: string | null;
  numbers_stale: boolean;
  last_intent: { action: string; actor: string; at: string } | null;
  keys_active: boolean;
  /** RET-1012-G4: the G2 drain switch read off the published pod doc. OMITTED when nothing publishes one — the card shows OFF and never invents a switch. */
  drain_switch?: { on: boolean; asleep: boolean; until: string | null; line: string | null } | null;
  /** RET-1012-G4: the quota card's published display state, lifted VERBATIM from the v2 feed row (RET-1005 display contract). */
  card_state?: string | null;
  /** RET-1012-G4: the card's verdict class, verbatim. */
  state_code?: 'running' | 'parked' | 'halted' | 'no_data' | 'error' | null;
  /** RET-1012-G4: the wallet's next day-unlock, verbatim. */
  unlocks_at?: string | null;
  /** RET-1012-G4: the card row's read-error class (e.g. stale_reading), verbatim. */
  error?: string | null;
}

export interface WalletIntentWriteResult {
  changed: boolean;
  action: WalletIntentAction;
  /**
   * The governed accounts of the wallet.
   * - `changed: true`  -> exactly the accounts an intent row was written for.
   * - `changed: false` -> ALL governed accounts of the wallet (nothing was
   *   written: the intent was already in place, or a concurrent identical
   *   write won the race).
   */
  accounts: string[];
  /**
   * The intent row: `at` is the stamp ACTUALLY written (the nudged
   * `created_at`), not the wall clock of the request.
   */
  intent: { action: string; actor: string; reason: string; at: string } | null;
  audit_id: string | null;
  ruling: MintedRuling | null;
  state: WalletStateView;
}

const PRIORITY_MIN = 0;
const PRIORITY_MAX = 1000;

/**
 * The owner order behind the manual Pause/Release surface (RET-1012-G3):
 * D-2026-12-04-33 — "the owner wants his own button to pause a wallet
 * manually via MNFS and to unpause it manually" (msg 1578553600727187624).
 * Every row this surface writes cites the ruling in square brackets.
 */
export const MANUAL_ACTION_RULING = 'D-2026-12-04-33';

/**
 * The owner order behind pause-all-except-one / release-others
 * (RET-1012-G5): D-2026-12-04-36 — "Ok for all and all the above" (owner
 * msg 2026-12-04 07:52 PM), which adds "Pause everything except one wallet
 * → one tap". Cited inside the note/reason rows this surface writes.
 */
export const MANUAL_OTHERS_RULING = 'D-2026-12-04-36';

/**
 * The tag that marks a stop as a pause-others stop: pause-others writes it
 * into every note/reason, and release-others releases ONLY wallets whose
 * current stop carries this tag — a budget stop, a reading-lost stop or a
 * stop made by hand with another note is never touched.
 */
export const PAUSE_OTHERS_TAG = 'pause-all-except';

/** One call per wallet per 10 s (double-click protection on a money surface). */
export const MANUAL_ACTION_RATE_LIMIT_MS = 10_000;

/** Owner free-text note cap (same boundary rules as the intent reason). */
export const MANUAL_NOTE_MAX = 500;

export type ManualActionKind = 'pause' | 'release';

/** The psm_park_log receipt this surface writes per governed account. */
export interface ManualPsmReceipt {
  account: string;
  action: 'park' | 'unpark';
  reason: string;
}

export interface WalletManualActionResult {
  action: ManualActionKind;
  wallet_id: string;
  name: string;
  /** False when the wallet was already fully in the requested state. */
  changed: boolean;
  accounts: string[];
  /** Every governed label with its is_active AFTER the call (read-back). */
  keys: Array<{ label: string; is_active: boolean }>;
  /** Labels the call actually flipped (empty on a no-op). */
  keys_flipped: string[];
  /** The psm_park_log rows written (empty on a no-op). */
  psm: ManualPsmReceipt[];
  /** True when a new wallet_owner_intents row was written. */
  intent_written: boolean;
  audit_id: string | null;
  ruling: MintedRuling | null;
  state: WalletStateView;
}

/** One wallet's outcome inside a pause-others / release-others answer. */
export interface WalletOthersOutcome {
  wallet_id: string;
  name: string;
  /** The wallet's state AFTER the call, read back — never assumed. */
  state: WalletStateView;
  /** Labels this call flipped (present on acted wallets). */
  keys_flipped?: string[];
  intent_written?: boolean;
  /** Why a wallet was skipped (present on skipped wallets). */
  why?: string;
  /** The armed switch lines that forced a skip (boost/drain). */
  switches?: string[];
}

/** The pause-others answer (RET-1012-G5): every wallet named + read back. */
export interface WalletPauseOthersResult {
  action: 'pause-others';
  kept_wallet: { id: string; name: string };
  ruled_by: string;
  paused: WalletOthersOutcome[];
  skipped: WalletOthersOutcome[];
  /** The kept wallet's own state read-back (must still be running). */
  state: WalletStateView;
}

/** The release-others answer (RET-1012-G5). */
export interface WalletReleaseOthersResult {
  action: 'release-others';
  ruled_by: string;
  released: WalletOthersOutcome[];
  skipped: WalletOthersOutcome[];
}

/**
 * Epoch millis of a `created_at` value.
 *
 * TypeORM hydrates a `timestamp` column as a JS Date (DateUtils
 * .normalizeHydratedDate), so the value can be a Date, an ISO string or a
 * number. Every comparison on the column therefore goes through this helper
 * — comparing a Date against an ISO string with `>=` is always false.
 */
export function epochMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value !== '') return Date.parse(value);
  return Number.NaN;
}

/** The ISO stamp of a hydrated `created_at` (Date -> ISO, string -> as-is). */
export function isoStamp(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value !== '') return value;
  const ms = epochMs(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

/** Postgres unique_violation: the same row was written concurrently. */
function isUniqueViolation(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  const driverCode = (error as { driverError?: { code?: unknown } } | null)?.driverError?.code;
  return code === '23505' || driverCode === '23505';
}

/** The room a key serves, derived from its label prefix (RCR / CCR / OTHER). */
export function roomOfLabel(label: string): string {
  const upper = (label ?? '').trim().toUpperCase();
  if (upper.startsWith('RCR')) return 'RCR';
  if (upper.startsWith('CCR')) return 'CCR';
  return 'OTHER';
}

/**
 * The drain-switch state (RET-1012-G2) of one governed account, read from
 * the published governor pod doc (the same file PublicQuotaService reads).
 * ret844_governor_mode publishes the per-wallet effect under
 * decision.drain_switch — either the full effect object or the plain line
 * the quota app shows. Absent/unreadable = OFF: the refusal must never fire
 * while the owner has not armed the switch.
 */
export function manualDrainState(account: string): { on: boolean; line: string | null } {
  const ration = readRationState();
  if (!ration.available) return { on: false, line: null };
  const decision = ration.accounts[account]?.decision;
  const raw = (decision as { drain_switch?: unknown } | undefined)?.drain_switch;
  if (!raw) return { on: false, line: null };
  if (typeof raw === 'string') return { on: /^DRAIN (ON|ASLEEP)\b/.test(raw), line: raw };
  const obj = raw as { flag_exists?: unknown; active?: unknown; sleeping?: unknown; line?: unknown };
  const line = typeof obj.line === 'string' ? obj.line : null;
  const on =
    obj.flag_exists === true ||
    obj.active === true ||
    obj.sleeping === true ||
    (line !== null && /^DRAIN (ON|ASLEEP)\b/.test(line));
  return { on, line };
}

/**
 * RET-1012-G4: the drain switch (G2) of one governed account, for the wallet
 * card's display. Same reader contract as manualDrainState, plus the display
 * facts the card needs: asleep (curfew) and the until stamp, taken from the
 * effect object or parsed out of the plain line. Absent/unreadable = OFF: the
 * card must never show a switch the owner has not armed.
 */
export function manualDrainSwitchState(
  account: string,
): { on: boolean; asleep: boolean; until: string | null; line: string | null } {
  const off = { on: false, asleep: false, until: null, line: null };
  const ration = readRationState();
  if (!ration.available) return off;
  const decision = ration.accounts[account]?.decision;
  const raw = (decision as { drain_switch?: unknown } | undefined)?.drain_switch;
  if (!raw) return off;
  const untilFromLine = (line: string): string | null => {
    const m = /\buntil\s+(\d{4}-\d{2}-\d{2}T[0-9:.]+Z?)/.exec(line);
    return m ? m[1] : null;
  };
  if (typeof raw === 'string') {
    return {
      on: /^DRAIN (ON|ASLEEP)\b/.test(raw),
      asleep: /^DRAIN ASLEEP\b/.test(raw),
      until: untilFromLine(raw),
      line: raw,
    };
  }
  const obj = raw as {
    flag_exists?: unknown;
    active?: unknown;
    sleeping?: unknown;
    asleep?: unknown;
    until?: unknown;
    line?: unknown;
  };
  const line = typeof obj.line === 'string' ? obj.line : null;
  const on =
    obj.flag_exists === true ||
    obj.active === true ||
    obj.sleeping === true ||
    obj.asleep === true ||
    (line !== null && /^DRAIN (ON|ASLEEP)\b/.test(line));
  const until =
    typeof obj.until === 'string' && obj.until.trim() !== ''
      ? obj.until
      : typeof obj.until === 'number' && Number.isFinite(obj.until)
        ? new Date(obj.until).toISOString()
        : line !== null
          ? untilFromLine(line)
          : null;
  return {
    on,
    asleep:
      obj.sleeping === true || obj.asleep === true || (line !== null && /^DRAIN ASLEEP\b/.test(line)),
    until,
    line,
  };
}

/**
 * The boost-switch state (RET-1012-G5) of one governed account, read from
 * the published governor pod doc — same reader contract as manualDrainState.
 * ret670_ration_governor stamps the boost effect under decision.boost_switch
 * (the effect object or the plain quota-app line). Absent/unreadable = OFF:
 * the skip must never fire while the owner has not armed the switch.
 */
export function manualBoostState(account: string): { on: boolean; line: string | null } {
  const ration = readRationState();
  if (!ration.available) return { on: false, line: null };
  const decision = ration.accounts[account]?.decision;
  const raw = (decision as { boost_switch?: unknown } | undefined)?.boost_switch;
  if (!raw) return { on: false, line: null };
  // the plain-line forms (boost_plain_line): "Boost until …", "BOOST ON …",
  // "BOOST ASLEEP (curfew …) …" are ON; "BOOST OFF …" is not.
  const lineOn = (line: string): boolean => /^Boost until\b|^BOOST (ON|ASLEEP)\b/.test(line);
  if (typeof raw === 'string') return { on: lineOn(raw), line: raw };
  const obj = raw as {
    flag_exists?: unknown;
    active?: unknown;
    sleeping?: unknown;
    asleep?: unknown;
    line?: unknown;
  };
  const line = typeof obj.line === 'string' ? obj.line : null;
  const explicit =
    obj.flag_exists !== undefined ||
    obj.active !== undefined ||
    obj.sleeping !== undefined ||
    obj.asleep !== undefined;
  if (explicit) {
    return {
      on:
        obj.flag_exists === true ||
        obj.active === true ||
        obj.sleeping === true ||
        obj.asleep === true,
      line,
    };
  }
  return { on: line !== null && lineOn(line), line };
}

/** The intent reason: cites the owner order in square brackets. */
function manualIntentReason(action: ManualActionKind, note: string): string {
  return `manual ${action} via mnfs quota app [${MANUAL_ACTION_RULING}]${
    note ? `: ${note}` : ''
  }`.slice(0, 500);
}

/**
 * The psm_park_log reason (the tick's shape: the WHY survives in the log).
 * A park row carries the G1 reason tag [park-reason=manual] so the tick's
 * classify never auto-releases it; every row cites the owner order.
 */
function manualPsmReason(
  action: ManualActionKind,
  walletName: string,
  account: string,
  note: string,
): string {
  const base =
    action === 'pause'
      ? `manual: owner pause via mnfs quota app (wallet ${walletName}, account ${account}) [park-reason=manual]`
      : `manual: owner release via mnfs quota app (wallet ${walletName}, account ${account})`;
  return `${base} [${MANUAL_ACTION_RULING}]${note ? ` ${note}` : ''}`.slice(0, 450);
}

@Injectable()
export class WalletConsoleService {
  private readonly logger = new Logger(WalletConsoleService.name);

  constructor(
    @InjectRepository(Tenant)
    private readonly tenantRepo: Repository<Tenant>,
    @InjectRepository(Wallet)
    private readonly walletRepo: Repository<Wallet>,
    @InjectRepository(WalletMember)
    private readonly memberRepo: Repository<WalletMember>,
    @InjectRepository(TenantProvider)
    private readonly providerRepo: Repository<TenantProvider>,
    @InjectRepository(WalletSettings)
    private readonly settingsRepo: Repository<WalletSettings>,
    @InjectRepository(WalletSettingsAudit)
    private readonly auditRepo: Repository<WalletSettingsAudit>,
    private readonly ledger: DecisionLedgerService,
    @InjectRepository(WalletOwnerIntent)
    private readonly intentRepo: Repository<WalletOwnerIntent>,
    // The raw writer for psm_park_log (the guard's own receipt table — no
    // TypeORM entity on purpose: the table is owned by the governor lane).
    // Optional so the console keeps constructing without it (tests inject a
    // fake; the manual-action methods are the only consumers).
    @Optional()
    @InjectDataSource()
    private readonly dataSource?: DataSource,
  ) {}

  /** Current settings for a wallet (defaults when the wallet was never tuned). */
  async getSettings(
    tenantId: string,
    userId: string | null,
    walletId: string,
  ): Promise<WalletSettingsView> {
    await this.assertOwner(tenantId, userId);
    const wallet = await this.findWallet(tenantId, walletId);
    const row = await this.settingsRepo.findOne({ where: { wallet_id: wallet.id } });
    const bindings = await this.bindingsOf(tenantId, wallet.id);
    return this.toView(wallet.id, tenantId, row, bindings);
  }

  /** Apply a settings change: validate → persist → audit → mint ruling. */
  async updateSettings(
    tenantId: string,
    userId: string | null,
    walletId: string,
    input: UpdateWalletSettingsInput,
  ): Promise<WalletSettingsUpdateResult> {
    await this.assertOwner(tenantId, userId);
    const wallet = await this.findWallet(tenantId, walletId);
    const existing = await this.settingsRepo.findOne({ where: { wallet_id: wallet.id } });
    const beforeBindings = await this.bindingsOf(tenantId, wallet.id);
    const before = this.toView(wallet.id, tenantId, existing, beforeBindings);
    const patch = await this.validatePatch(tenantId, input);
    const now = new Date().toISOString();

    // Key bindings change the wallet's MEMBERSHIP rows, not the settings row.
    if (patch.key_bindings !== undefined) {
      await this.applyBindings(tenantId, wallet.id, patch.key_bindings);
    }
    const afterBindings =
      patch.key_bindings !== undefined
        ? await this.bindingsOf(tenantId, wallet.id)
        : beforeBindings;

    const after: WalletSettingsView = {
      ...before,
      ...patch,
      key_bindings: afterBindings,
      updated_at: now,
      updated_by_user_id: userId,
    };
    if (!this.differs(before, after)) {
      return { settings: before, changed: false, audit_id: null, ruling: null };
    }

    const row = Object.assign(new WalletSettings(), {
      wallet_id: wallet.id,
      tenant_id: tenantId,
      drain_day_enabled: after.drain_day_enabled,
      priority: after.priority,
      parked: after.parked,
      kill_switch_fallback: after.kill_switch_fallback,
      daily_lines: after.daily_lines,
      reserve_pct: after.reserve_pct,
      rollover_enabled: after.rollover_enabled,
      cross_class_pause: after.cross_class_pause,
      updated_by_user_id: userId,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    });
    await this.settingsRepo.save(row);

    const ruling = await this.ledger.mint({
      tenant_id: tenantId,
      wallet_id: wallet.id,
      actor_user_id: userId,
      action: 'settings.update',
      summary: this.summarize(before, after),
      before: before as unknown as Record<string, unknown>,
      after: after as unknown as Record<string, unknown>,
    });

    const audit = Object.assign(new WalletSettingsAudit(), {
      id: randomUUID(),
      wallet_id: wallet.id,
      tenant_id: tenantId,
      actor_user_id: userId,
      action: 'settings.update',
      before: before as unknown as Record<string, unknown>,
      after: after as unknown as Record<string, unknown>,
      ruling_id: ruling.id,
      created_at: now,
    });
    await this.auditRepo.save(audit);

    return { settings: after, changed: true, audit_id: audit.id, ruling };
  }

  /**
   * Record the owner's pause/resume INTENT (RET-776-B).
   *
   * The intent is a ROW in wallet_owner_intents — keys are NEVER flipped
   * here; the governor + tick (RET-776-A) read the table and park/unpark.
   * One row is inserted per governed account whose LATEST intent differs
   * (insert, not save — every column is a primary column); repeating the
   * same action is a no-op (no row, no audit, no mint). Every write also
   * gets a wallet_settings_audit row + a decisions-ledger ruling, exactly
   * like a settings change.
   */
  async setOwnerIntent(
    tenantId: string,
    userId: string | null,
    walletId: string,
    input: { action?: unknown; reason?: unknown },
  ): Promise<WalletIntentWriteResult> {
    await this.assertOwner(tenantId, userId);
    const action = WALLET_INTENT_ACTIONS.find((a) => a === input?.action);
    if (!action) throw new BadRequestException("action must be 'pause' or 'resume'");
    if (input.reason !== undefined && input.reason !== null && typeof input.reason !== 'string') {
      throw new BadRequestException('reason must be a string');
    }
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (reason.length > WALLET_INTENT_REASON_MAX) {
      throw new BadRequestException(
        `reason must be at most ${WALLET_INTENT_REASON_MAX} characters`,
      );
    }
    // Postgres text rejects control characters (0x00 included) — the insert
    // would blow up AFTER the ledger + audit rows were already written, so the
    // reason is screened at the trust boundary instead.
    if (/[\u0000-\u001F\u007F]/.test(reason)) {
      throw new BadRequestException('reason must not contain control characters');
    }
    const wallet = await this.findWallet(tenantId, walletId);
    const accounts = await this.governedAccounts(tenantId, wallet.id);
    if (accounts.length === 0) {
      throw new BadRequestException('no governed account behind this wallet');
    }

    const before = await this.stateViewOf(wallet, tenantId);
    const latestByAccount = await this.latestIntentsByAccount(accounts);
    const pending: string[] = [];
    for (const account of accounts) {
      if (latestByAccount.get(account)?.action !== action) pending.push(account);
    }
    if (pending.length === 0) {
      const last = this.newestOf(latestByAccount);
      return {
        changed: false,
        action,
        accounts,
        intent: last
          ? {
              action: last.action,
              actor: last.actor,
              reason: last.reason,
              at: isoStamp(last.created_at),
            }
          : null,
        audit_id: null,
        ruling: null,
        state: before,
      };
    }

    // assertOwner already answered 401 for a null user — the actor is set.
    const actor = userId as string;
    const now = new Date().toISOString();
    const nowMs = Date.parse(now);
    const summary = `owner ${action} intent for wallet ${wallet.name} (${pending.join(', ')})${
      reason ? `: ${reason}` : ''
    }`;

    // 1) THE INTENT ROWS FIRST. They are the write; the ledger ruling and
    //    the audit row are RECEIPTS of it. A receipt can fail, the write
    //    cannot be undone.
    const stamps = new Map<string, string>();
    for (const account of pending) {
      const latest = latestByAccount.get(account);
      // The composite PK includes created_at: nudge the stamp past the newest
      // row this intent replaces so two writes can never collide on it.
      // TypeORM hydrates the column as a JS Date -> compare NUMERICALLY.
      const latestMs = latest ? epochMs(latest.created_at) : Number.NaN;
      const stamp =
        latest && Number.isFinite(latestMs) && latestMs >= nowMs
          ? new Date(latestMs + 1).toISOString()
          : now;
      stamps.set(account, stamp);
    }
    try {
      for (const account of pending) {
        await this.intentRepo.insert(
          Object.assign(new WalletOwnerIntent(), {
            account,
            action,
            actor,
            reason,
            created_at: stamps.get(account) ?? now,
          }),
        );
      }
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      // 23505: a concurrent identical write landed this row first. Re-read
      // the state and answer "nothing changed" — no mint, no audit.
      const after = await this.stateViewOf(wallet, tenantId);
      const last = this.newestOf(await this.latestIntentsByAccount(accounts));
      return {
        changed: false,
        action,
        accounts,
        intent: last
          ? {
              action: last.action,
              actor: last.actor,
              reason: last.reason,
              at: isoStamp(last.created_at),
            }
          : null,
        audit_id: null,
        ruling: null,
        state: after,
      };
    }

    // The stamp actually written (the newest one when several accounts were
    // written): the answer reports what landed, not the wall clock.
    const writtenAt = [...stamps.values()].sort((a, b) => epochMs(b) - epochMs(a))[0] ?? now;

    // 2) THE RECEIPTS. A mint or audit failure AFTER the intent landed is
    //    logged, never thrown: the owner's intent is already recorded.
    let ruling: MintedRuling | null = null;
    try {
      ruling = await this.ledger.mint({
        tenant_id: tenantId,
        wallet_id: wallet.id,
        actor_user_id: actor,
        action: `intent.${action}`,
        summary,
        before: { state: before.state } as unknown as Record<string, unknown>,
        after: {
          intent: { action, actor, reason, at: writtenAt },
          accounts: pending,
        } as unknown as Record<string, unknown>,
      });
    } catch (error) {
      this.logger.error(
        `wallet-console: decision-ledger mint failed for wallet ${wallet.id} (intent ${action} landed): ${error}`,
      );
    }

    let auditId: string | null = null;
    try {
      const audit = Object.assign(new WalletSettingsAudit(), {
        id: randomUUID(),
        wallet_id: wallet.id,
        tenant_id: tenantId,
        actor_user_id: actor,
        action: `intent.${action}`,
        before: { state: before.state } as unknown as Record<string, unknown>,
        after: {
          intent: { action, actor, reason, at: writtenAt },
          accounts: pending,
        } as unknown as Record<string, unknown>,
        ruling_id: ruling?.id ?? null,
        created_at: now,
      });
      await this.auditRepo.save(audit);
      auditId = audit.id;
    } catch (error) {
      this.logger.error(
        `wallet-console: audit write failed for wallet ${wallet.id} (intent ${action} landed): ${error}`,
      );
    }

    const state = await this.stateViewOf(wallet, tenantId);
    return {
      changed: true,
      action,
      accounts: pending,
      intent: { action, actor, reason, at: writtenAt },
      audit_id: auditId,
      ruling,
      state,
    };
  }

  // ---------------------------------------------------------------------------
  // RET-1012-G3: owner-only manual Pause / Release per wallet
  // (owner order D-2026-12-04-33, msg 1578553600727187624).
  //
  // Pause = the guard's own writer shape, run by the app: label-scoped keys
  // off on tenant_providers + a psm_park_log `park` row tagged
  // [park-reason=manual] (RET-1012-G1's never-auto-release hold) + a
  // wallet_owner_intents `pause` row (the tick's durable backstop: the
  // verdict parks for that account until an owner RESUME, never by its own
  // day flip). Release = keys on + the matching `unpark` row + `resume`.
  //
  // Both refuse with 409 while a drain switch (RET-1012-G2) is armed for any
  // governed account, and both are rate-limited to one call per wallet per
  // 10 s. A refused call (401/403/409) never consumes the rate-limit window.
  // ---------------------------------------------------------------------------

  /** Last manual-action epoch per wallet id (in-memory; single replica). */
  private readonly lastManualActionAt = new Map<string, number>();

  /**
   * Last bulk (pause-others / release-others) epoch per rate key — the bulk
   * call is limited once per kept wallet (`others-pause:<id>`) or once per
   * tenant (`others-release`), NOT per affected wallet.
   */
  private readonly lastOthersActionAt = new Map<string, number>();

  /** Injectable clock for the rate-limit window (tests override). */
  protected nowMs(): number {
    return Date.now();
  }

  async pauseWallet(
    tenantId: string,
    userId: string | null,
    walletId: string,
    input: { note?: unknown },
  ): Promise<WalletManualActionResult> {
    return this.manualAction(tenantId, userId, walletId, 'pause', input);
  }

  async releaseWallet(
    tenantId: string,
    userId: string | null,
    walletId: string,
    input: { note?: unknown },
  ): Promise<WalletManualActionResult> {
    return this.manualAction(tenantId, userId, walletId, 'release', input);
  }

  /**
   * PAUSE ALL EXCEPT ONE (RET-1012-G5, owner order D-2026-12-04-36): one tap
   * pauses every OTHER wallet the governor governs, through the tick's own
   * writer shape (applyManualAction — intent rows + key flips + psm park
   * rows with [park-reason=manual]) with the note
   * "pause-all-except <kept>, owner".
   *
   * - A wallet that is already stopped KEEPS ITS OWN REASON: it is skipped,
   *   never relabelled (a budget halt or a hand stop is never claimed).
   * - A wallet with a boost (G5) or a drain (G2) switch on is skipped and
   *   NAMED in the answer — the levers never fight each other.
   * - The kept wallet itself is never touched.
   * - One rate-limit window per kept wallet per 10 s; inner writes do not
   *   burn the per-wallet windows.
   * - The answer lists each wallet with its state read back after the call.
   */
  async pauseOthers(
    tenantId: string,
    userId: string | null,
    input: { wallet?: unknown; note?: unknown },
  ): Promise<WalletPauseOthersResult> {
    await this.assertOwner(tenantId, userId);
    const keptId = typeof input?.wallet === 'string' ? input.wallet.trim() : '';
    if (!keptId) {
      throw new BadRequestException('wallet (the id of the one wallet to KEEP running) is required');
    }
    const kept = await this.findWallet(tenantId, keptId);
    const keptAccounts = await this.governedAccounts(tenantId, kept.id);
    if (keptAccounts.length === 0) {
      throw new BadRequestException('no governed account behind this wallet');
    }
    this.othersRateLimit(`others-pause:${kept.id}`);

    const wallets = await this.walletRepo.find({ where: { tenant_id: tenantId } });
    const paused: WalletOthersOutcome[] = [];
    const skipped: WalletOthersOutcome[] = [];
    for (const wallet of wallets) {
      if (wallet.id === kept.id) continue;
      const name = wallet.name ?? wallet.id;
      const base = { wallet_id: wallet.id, name };
      const accounts = await this.governedAccounts(tenantId, wallet.id);
      if (accounts.length === 0) {
        skipped.push({ ...base, why: 'no governed account — outside the guard', state: await this.stateViewOf(wallet, tenantId) });
        continue;
      }
      const switches = [
        ...accounts
          .map((account) => ({ account, ...manualDrainState(account) }))
          .filter((d) => d.on)
          .map((d) => `drain: ${d.line ?? 'DRAIN ON'}`),
        ...accounts
          .map((account) => ({ account, ...manualBoostState(account) }))
          .filter((b) => b.on)
          .map((b) => `boost: ${b.line ?? 'BOOST ON'}`),
      ];
      if (switches.length > 0) {
        skipped.push({ ...base, why: 'switch armed — skipped', switches, state: await this.stateViewOf(wallet, tenantId) });
        continue;
      }
      const before = await this.stateViewOf(wallet, tenantId);
      if (before.state !== 'running') {
        skipped.push({ ...base, why: 'already stopped — keeps its own reason', state: before });
        continue;
      }
      const note = `${PAUSE_OTHERS_TAG} ${kept.name ?? kept.id}, owner [${MANUAL_OTHERS_RULING}]`;
      try {
        const result = await this.applyManualAction(tenantId, userId, wallet.id, 'pause', note, {
          rateKey: `manual:${wallet.id}`,
          consumeRateLimit: false,
        });
        paused.push({
          ...base,
          state: result.state,
          keys_flipped: result.keys_flipped,
          intent_written: result.intent_written,
        });
      } catch (error) {
        if (error instanceof ConflictException) {
          skipped.push({ ...base, why: error.message, state: await this.stateViewOf(wallet, tenantId) });
          continue;
        }
        throw error;
      }
    }
    return {
      action: 'pause-others',
      kept_wallet: { id: kept.id, name: kept.name ?? kept.id },
      ruled_by: MANUAL_OTHERS_RULING,
      paused,
      skipped,
      state: await this.stateViewOf(kept, tenantId),
    };
  }

  /**
   * RELEASE THE PAUSE-OTHERS STOPS (RET-1012-G5): releases ONLY the wallets
   * whose current stop carries the pause-others tag (PAUSE_OTHERS_TAG) in
   * the intent reason — the tag pause-others wrote. A budget stop, a
   * reading-lost stop or a stop made by hand with another note is NEVER
   * released: its latest pause intent either does not exist (governor park)
   * or carries a different note. One window per tenant per 10 s.
   */
  async releaseOthers(
    tenantId: string,
    userId: string | null,
    _input: Record<string, unknown> = {},
  ): Promise<WalletReleaseOthersResult> {
    await this.assertOwner(tenantId, userId);
    this.othersRateLimit('others-release');

    const wallets = await this.walletRepo.find({ where: { tenant_id: tenantId } });
    const released: WalletOthersOutcome[] = [];
    const skipped: WalletOthersOutcome[] = [];
    for (const wallet of wallets) {
      const name = wallet.name ?? wallet.id;
      const base = { wallet_id: wallet.id, name };
      const accounts = await this.governedAccounts(tenantId, wallet.id);
      if (accounts.length === 0) {
        skipped.push({ ...base, why: 'no governed account — outside the guard', state: await this.stateViewOf(wallet, tenantId) });
        continue;
      }
      const latestByAccount = await this.latestIntentsByAccount(accounts);
      const ours = accounts.filter((account) => {
        const row = latestByAccount.get(account);
        return row?.action === 'pause' && String(row.reason ?? '').includes(PAUSE_OTHERS_TAG);
      });
      const foreign = accounts.filter((account) => {
        const row = latestByAccount.get(account);
        return row?.action === 'pause' && !String(row.reason ?? '').includes(PAUSE_OTHERS_TAG);
      });
      if (ours.length === 0) {
        skipped.push({
          ...base,
          why: foreign.length > 0
            ? 'stop made by hand / with another note — never released here'
            : 'not stopped by pause-others — nothing to release',
          state: await this.stateViewOf(wallet, tenantId),
        });
        continue;
      }
      if (foreign.length > 0) {
        skipped.push({
          ...base,
          why: `mixed stops — ${foreign.join(', ')} stopped by hand with another note, wallet left alone`,
          state: await this.stateViewOf(wallet, tenantId),
        });
        continue;
      }
      const note = `${PAUSE_OTHERS_TAG} undone, owner [${MANUAL_OTHERS_RULING}]`;
      try {
        const result = await this.applyManualAction(tenantId, userId, wallet.id, 'release', note, {
          rateKey: `manual:${wallet.id}`,
          consumeRateLimit: false,
        });
        released.push({
          ...base,
          state: result.state,
          keys_flipped: result.keys_flipped,
          intent_written: result.intent_written,
        });
      } catch (error) {
        if (error instanceof ConflictException) {
          skipped.push({ ...base, why: error.message, state: await this.stateViewOf(wallet, tenantId) });
          continue;
        }
        throw error;
      }
    }
    return { action: 'release-others', ruled_by: MANUAL_OTHERS_RULING, released, skipped };
  }

  /** One bulk call per rate key per 10 s (same window as the single wallet). */
  private othersRateLimit(rateKey: string): void {
    const now = this.nowMs();
    const last = this.lastOthersActionAt.get(rateKey);
    if (last !== undefined && now - last < MANUAL_ACTION_RATE_LIMIT_MS) {
      throw new HttpException(
        {
          statusCode: 429,
          error: 'Too Many Requests',
          message: `one call per ${MANUAL_ACTION_RATE_LIMIT_MS / 1000} s — slow down`,
          retry_after_ms: MANUAL_ACTION_RATE_LIMIT_MS - (now - last),
        },
        429,
      );
    }
    this.lastOthersActionAt.set(rateKey, now);
  }

  private async manualAction(
    tenantId: string,
    userId: string | null,
    walletId: string,
    action: ManualActionKind,
    input: { note?: unknown },
  ): Promise<WalletManualActionResult> {
    return this.applyManualAction(tenantId, userId, walletId, action, this.validateNote(input?.note), {
      rateKey: walletId,
      consumeRateLimit: true,
    });
  }

  /**
   * The one writer shape of the manual surface (RET-1012-G3): intent row ->
   * key flip + read-back verify + psm_park_log rows -> ledger ruling + audit
   * row. `consumeRateLimit: false` lets a bulk call (pause-others /
   * release-others, RET-1012-G5) walk every wallet through this same writer
   * without burning each wallet's single-call 10 s window — the bulk call is
   * rate-limited once by its own key instead.
   */
  private async applyManualAction(
    tenantId: string,
    userId: string | null,
    walletId: string,
    action: ManualActionKind,
    note: string,
    opts: { rateKey?: string; consumeRateLimit?: boolean } = {},
  ): Promise<WalletManualActionResult> {
    await this.assertOwner(tenantId, userId);
    const wallet = await this.findWallet(tenantId, walletId);
    const accounts = await this.governedAccounts(tenantId, wallet.id);
    if (accounts.length === 0) {
      throw new BadRequestException('no governed account behind this wallet');
    }

    // RET-1012-G2 refusal FIRST (it must not consume the rate-limit window):
    // a drain switch armed for any governed account wins until it lapses —
    // pause/release would fight the drain machinery.
    const armed = accounts
      .map((account) => ({ account, ...manualDrainState(account) }))
      .filter((d) => d.on);
    if (armed.length > 0) {
      throw new ConflictException(
        `drain switch is on for ${armed.map((d) => d.account).join(', ')} — pause/release is refused while it is armed (${armed
          .map((d) => d.line ?? 'DRAIN ON')
          .join('; ')})`,
      );
    }

    // Rate limit: one call per wallet per 10 s across both verbs. A bulk
    // call (consumeRateLimit: false) carries its own single window and must
    // not consume the per-wallet ones.
    const now = this.nowMs();
    if (opts.consumeRateLimit !== false) {
      const rateKey = opts.rateKey ?? walletId;
      const last = this.lastManualActionAt.get(rateKey);
      if (last !== undefined && now - last < MANUAL_ACTION_RATE_LIMIT_MS) {
        throw new HttpException(
          {
            statusCode: 429,
            error: 'Too Many Requests',
            message: `one call per wallet per ${MANUAL_ACTION_RATE_LIMIT_MS / 1000} s — slow down`,
            retry_after_ms: MANUAL_ACTION_RATE_LIMIT_MS - (now - last),
          },
          429,
        );
      }
      this.lastManualActionAt.set(rateKey, now);
    }

    // The labels the guard's own writer would flip: every member key label
    // that maps to a governed account of THIS wallet. Member keys the ration
    // state does not govern are NOT touched (they are outside the guard).
    const members = await this.memberRepo.find({
      where: { wallet_id: wallet.id, tenant_id: tenantId },
    });
    const keys = await this.providerRepo.find({ where: { tenant_id: tenantId } });
    const keyById = new Map(keys.map((k) => [k.id, k]));
    const ration = readRationState();
    const labelToAccount = new Map<string, string>();
    for (const member of members) {
      const label = keyById.get(member.tenant_provider_id)?.label ?? '';
      const account = ration.account_by_key[label];
      if (account && accounts.includes(account)) labelToAccount.set(label, account);
    }
    const labels = [...labelToAccount.keys()].sort();
    if (labels.length === 0) {
      throw new BadRequestException('no governed account behind this wallet');
    }

    const target = action === 'release';
    const before = await this.stateViewOf(wallet, tenantId);
    const beforeRows = await this.providerRepo.find({ where: { label: In(labels) } });
    const beforeState: Record<string, { is_active: boolean; updated_at: string }> = {};
    for (const row of beforeRows) {
      beforeState[row.label] = {
        is_active: row.is_active === true,
        updated_at: isoStamp(row.updated_at),
      };
    }
    const allAtTarget = labels.length > 0 && labels.every((lb) => beforeState[lb]?.is_active === target);

    const latestByAccount = await this.latestIntentsByAccount(accounts);
    // The intent contract (RET-776, pinned) is EXACTLY 'pause' | 'resume' —
    // a manual release writes a 'resume' row so the tick's owner-resume and
    // the governor's own-day-flip hold treat it like any owner RESUME.
    const intentAction: WalletIntentAction = action === 'release' ? 'resume' : 'pause';
    const pending = accounts.filter((a) => latestByAccount.get(a)?.action !== intentAction);
    const changed = !allAtTarget || pending.length > 0;

    // 1) THE OWNER ORDER OF RECORD FIRST: wallet_owner_intents rows — the
    //    tick's durable backstop (a pause intent parks the verdict for that
    //    account until an owner RESUME, never by its own day flip).
    let intentWritten = false;
    if (pending.length > 0) {
      const actor = userId as string;
      const nowIso = new Date(this.nowMs()).toISOString();
      const reason = manualIntentReason(action, note);
      const stamps = new Map<string, string>();
      for (const account of pending) {
        const latest = latestByAccount.get(account);
        const latestMs = latest ? epochMs(latest.created_at) : Number.NaN;
        // Composite PK includes created_at: nudge past the newest row this
        // intent replaces so two writes can never collide on it.
        const stamp =
          latest && Number.isFinite(latestMs) && latestMs >= now
            ? new Date(latestMs + 1).toISOString()
            : nowIso;
        stamps.set(account, stamp);
      }
      try {
        for (const account of pending) {
          await this.intentRepo.insert(
            Object.assign(new WalletOwnerIntent(), {
              account,
              action: intentAction,
              actor,
              reason,
              created_at: stamps.get(account) ?? nowIso,
            }),
          );
        }
        intentWritten = true;
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        // 23505: a concurrent identical write landed the row first — the
        // owner order is already on record; keep going with the keys.
        this.logger.warn(
          `wallet-console: concurrent identical intent for wallet ${wallet.id} (${action}) — no new intent row`,
        );
      }
    }

    // 2) THE KEYS: label-scoped flip + read-back verify + psm_park_log rows
    //    (the same writer shape as ret670_enforce_tick._apply_key_action).
    let keysFlipped: string[] = [];
    const psm: ManualPsmReceipt[] = [];
    if (!allAtTarget) {
      await this.providerRepo.update(
        { label: In(labels) },
        { is_active: target, updated_at: new Date(this.nowMs()).toISOString() },
      );
      const afterRows = await this.providerRepo.find({ where: { label: In(labels) } });
      const verified = labels.every(
        (lb) => afterRows.find((r) => r.label === lb)?.is_active === target,
      );
      keysFlipped = afterRows
        .filter((r) => r.is_active === target && labels.includes(r.label))
        .map((r) => r.label)
        .sort();
      for (const account of accounts) {
        const acctLabels = labels.filter((lb) => labelToAccount.get(lb) === account);
        if (acctLabels.length === 0) continue;
        const reason = manualPsmReason(action, wallet.name, account, note);
        psm.push({ account, action: target ? 'unpark' : 'park', reason });
        await this.dataSource?.query(
          'INSERT INTO psm_park_log (action, account, labels, reason, before_state) VALUES ($1, $2, $3, $4, $5::jsonb)',
          [
            target ? 'unpark' : 'park',
            account,
            acctLabels.join(', '),
            reason,
            JSON.stringify(beforeState),
          ],
        );
      }
      if (!verified) {
        throw new InternalServerErrorException(
          `manual ${action}: keys read-back verify FAILED for ${labels.join(', ')}`,
        );
      }
    }

    // 3) RECEIPTS: ledger ruling + audit row (a receipt failure is logged,
    //    never thrown — the owner order + the keys are already durable).
    const afterRows =
      !changed
        ? beforeRows
        : await this.providerRepo.find({ where: { label: In(labels) } });
    const afterKeys = afterRows
      .filter((r) => labels.includes(r.label))
      .map((r) => ({ label: r.label, is_active: r.is_active === true }))
      .sort((a, b) => a.label.localeCompare(b.label));
    const summary = `owner ${action} wallet ${wallet.name} manually (${
      keysFlipped.length > 0
        ? `keys ${keysFlipped.join(', ')} -> ${target ? 'on' : 'off'}`
        : 'already in state'
    })${note ? `: ${note}` : ''} [${MANUAL_ACTION_RULING}]`;
    let ruling: MintedRuling | null = null;
    try {
      ruling = await this.ledger.mint({
        tenant_id: tenantId,
        wallet_id: wallet.id,
        actor_user_id: userId as string,
        action: `manual.${action}`,
        summary,
        before: { state: before.state, keys: beforeState },
        after: { keys: afterKeys, accounts, psm },
      });
    } catch (error) {
      this.logger.error(
        `wallet-console: decision-ledger mint failed for wallet ${wallet.id} (manual ${action} applied): ${error}`,
      );
    }

    let auditId: string | null = null;
    try {
      const audit = Object.assign(new WalletSettingsAudit(), {
        id: randomUUID(),
        wallet_id: wallet.id,
        tenant_id: tenantId,
        actor_user_id: userId as string,
        action: `manual.${action}`,
        before: { state: before.state, keys: beforeState },
        after: { keys: afterKeys, accounts, psm, note, intent_written: intentWritten },
        ruling_id: ruling?.id ?? null,
        created_at: new Date(this.nowMs()).toISOString(),
      });
      await this.auditRepo.save(audit);
      auditId = audit.id;
    } catch (error) {
      this.logger.error(
        `wallet-console: audit write failed for wallet ${wallet.id} (manual ${action} applied): ${error}`,
      );
    }

    const state = await this.stateViewOf(wallet, tenantId);
    return {
      action,
      wallet_id: wallet.id,
      name: wallet.name,
      changed,
      accounts,
      keys: afterKeys,
      keys_flipped: keysFlipped,
      psm,
      intent_written: intentWritten,
      audit_id: auditId,
      ruling,
      state,
    };
  }

  /** Free-text note at the trust boundary (same rules as the intent reason). */
  private validateNote(raw: unknown): string {
    if (raw === undefined || raw === null) return '';
    if (typeof raw !== 'string') throw new BadRequestException('note must be a string');
    const note = raw.trim();
    if (note.length > MANUAL_NOTE_MAX) {
      throw new BadRequestException(`note must be at most ${MANUAL_NOTE_MAX} characters`);
    }
    // Postgres text rejects control characters (0x00 included) — screened at
    // the trust boundary, the same way the intent reason is.
    if (/[\u0000-\u001F\u007F]/.test(note)) {
      throw new BadRequestException('note must not contain control characters');
    }
    return note;
  }

  /**
   * The wallet's runtime state (RET-776-B D4). Quota numbers stay null here —
   * the controller merges them from PublicQuotaService.feed().
   */
  async getWalletState(
    tenantId: string,
    userId: string | null,
    walletId: string,
  ): Promise<WalletStateView> {
    await this.assertOwner(tenantId, userId);
    const wallet = await this.findWallet(tenantId, walletId);
    return this.stateViewOf(wallet, tenantId);
  }

  /** Audit trail for a wallet (newest first). */
  async listAudit(
    tenantId: string,
    userId: string | null,
    walletId: string,
    limit = 50,
  ): Promise<WalletSettingsAudit[]> {
    await this.assertOwner(tenantId, userId);
    const wallet = await this.findWallet(tenantId, walletId);
    const capped = Math.min(Math.max(limit, 1), 200);
    return this.auditRepo.find({
      where: { wallet_id: wallet.id, tenant_id: tenantId },
      order: { created_at: 'DESC' },
      take: capped,
    });
  }

  /** Wallets of the tenant with their member key labels (console read model). */
  async listWallets(
    tenantId: string,
    userId: string | null,
  ): Promise<Array<{ wallet: WalletViewLite; settings: WalletSettingsView }>> {
    await this.assertOwner(tenantId, userId);
    const wallets = await this.walletRepo.find({ where: { tenant_id: tenantId } });
    if (wallets.length === 0) return [];
    const members = await this.memberRepo.find({ where: { tenant_id: tenantId } });
    const keys = await this.providerRepo.find({
      where: { tenant_id: tenantId },
      select: ['id', 'label', 'provider'],
    });
    const keyById = new Map(keys.map((k) => [k.id, k]));
    const membersByWallet = new Map<string, WalletMember[]>();
    for (const member of members) {
      const list = membersByWallet.get(member.wallet_id) ?? [];
      list.push(member);
      membersByWallet.set(member.wallet_id, list);
    }
    const out: Array<{ wallet: WalletViewLite; settings: WalletSettingsView }> = [];
    for (const wallet of wallets) {
      const row = await this.settingsRepo.findOne({ where: { wallet_id: wallet.id } });
      const memberList = membersByWallet.get(wallet.id) ?? [];
      const bindings: WalletKeyBinding[] = memberList
        .map((m) => {
          const key = keyById.get(m.tenant_provider_id);
          return {
            room: roomOfLabel(key?.label ?? ''),
            tenant_provider_id: m.tenant_provider_id,
            label: key?.label ?? 'Unknown',
            provider: key?.provider ?? 'unknown',
          };
        })
        .sort((a, b) => a.room.localeCompare(b.room) || a.label.localeCompare(b.label));
      out.push({
        wallet: {
          id: wallet.id,
          name: wallet.name,
          color: wallet.color,
          member_keys: bindings.map((b) => ({
            tenant_provider_id: b.tenant_provider_id,
            label: b.label,
            provider: b.provider,
          })),
        },
        settings: this.toView(wallet.id, tenantId, row, bindings),
      });
    }
    return out;
  }

  /**
   * The registered keys a wallet can be bound to (D-2026-11-22-13): the
   * tenant's provider keys, each with the room it serves and the wallet it is
   * currently bound to. This is the ONLY place wallet→key bindings change.
   */
  async listProviderKeys(tenantId: string, userId: string | null): Promise<ProviderKeyView[]> {
    await this.assertOwner(tenantId, userId);
    const keys = await this.providerRepo.find({ where: { tenant_id: tenantId } });
    const members = await this.memberRepo.find({ where: { tenant_id: tenantId } });
    const boundBy = new Map<string, string>();
    for (const member of members) {
      boundBy.set(member.tenant_provider_id, member.wallet_id);
    }
    return keys
      .map((key) => ({
        id: key.id,
        label: key.label,
        provider: key.provider,
        room: roomOfLabel(key.label),
        bound_wallet_id: boundBy.get(key.id) ?? null,
      }))
      .sort((a, b) => a.room.localeCompare(b.room) || a.label.localeCompare(b.label));
  }

  /** Owner-only gate: the authenticated user must own the tenant. */
  async assertOwner(tenantId: string, userId: string | null): Promise<void> {
    if (!tenantId) throw new UnauthorizedException('A tenant-scoped credential is required');
    if (!userId) throw new UnauthorizedException('An authenticated user is required');
    const tenant = await this.tenantRepo.findOne({ where: { id: tenantId } });
    if (!tenant) throw new NotFoundException('Tenant not found');
    if (!tenant.owner_user_id || tenant.owner_user_id !== userId) {
      throw new ForbiddenException('Wallet settings are owner-only');
    }
  }

  private async findWallet(tenantId: string, walletId: string): Promise<Wallet> {
    const wallet = await this.walletRepo.findOne({ where: { id: walletId, tenant_id: tenantId } });
    if (!wallet) throw new NotFoundException('Wallet not found');
    return wallet;
  }

  /**
   * Governed accounts behind a wallet (RET-776-B D2): the unique ration
   * account of each member key — account := ration.account_by_key[label],
   * NEVER the wallet id or the key label. Empty = nothing to govern.
   */
  private async governedAccounts(tenantId: string, walletId: string): Promise<string[]> {
    const members = await this.memberRepo.find({
      where: { wallet_id: walletId, tenant_id: tenantId },
    });
    if (members.length === 0) return [];
    const keys = await this.providerRepo.find({
      where: { tenant_id: tenantId },
      select: ['id', 'label', 'provider'],
    });
    const keyById = new Map(keys.map((k) => [k.id, k]));
    const ration = readRationState();
    const accounts = new Set<string>();
    for (const member of members) {
      const label = keyById.get(member.tenant_provider_id)?.label ?? '';
      const account = ration.account_by_key[label];
      if (account) accounts.add(account);
    }
    return [...accounts].sort();
  }

  /** The newest intent row of one account — the governor's read: latest wins. */
  private latestIntentFor(account: string): Promise<WalletOwnerIntent | null> {
    return this.intentRepo.findOne({ where: { account }, order: { created_at: 'DESC' } });
  }

  /** The latest intent row of every governed account (null = no intent). */
  private async latestIntentsByAccount(
    accounts: string[],
  ): Promise<Map<string, WalletOwnerIntent | null>> {
    const byAccount = new Map<string, WalletOwnerIntent | null>();
    for (const account of accounts) {
      byAccount.set(account, await this.latestIntentFor(account));
    }
    return byAccount;
  }

  private newestOf(byAccount: Map<string, WalletOwnerIntent | null>): WalletOwnerIntent | null {
    let newest: WalletOwnerIntent | null = null;
    for (const row of byAccount.values()) {
      // created_at is hydrated as a JS Date by TypeORM -> compare numerically.
      if (row && (newest === null || epochMs(row.created_at) > epochMs(newest.created_at))) {
        newest = row;
      }
    }
    return newest;
  }

  /**
   * Build the state view. Owner intent outranks governor parking: the owner
   * said pause, the wallet stays paused_by_owner even if the governor also
   * parked it. Quota numbers are merged by the controller from the feed.
   */
  private async stateViewOf(wallet: Wallet, tenantId: string): Promise<WalletStateView> {
    const accounts = await this.governedAccounts(tenantId, wallet.id);
    const latestByAccount = await this.latestIntentsByAccount(accounts);
    const lastIntent = this.newestOf(latestByAccount);
    const settings = await this.settingsRepo.findOne({ where: { wallet_id: wallet.id } });
    const members = await this.memberRepo.find({
      where: { wallet_id: wallet.id, tenant_id: tenantId },
    });
    const keys =
      members.length > 0
        ? await this.providerRepo.find({
            where: { tenant_id: tenantId },
            select: ['id', 'label', 'provider', 'is_active'],
          })
        : [];
    const keyById = new Map(keys.map((k) => [k.id, k]));
    const keysActive =
      members.length > 0 &&
      members.every((m) => keyById.get(m.tenant_provider_id)?.is_active === true);
    const governorParked =
      members.length > 0 &&
      members.some((m) => keyById.get(m.tenant_provider_id)?.is_active === false);
    // S4 (D4 amendment): the wallet reads as owner-paused when ANY governed
    // account's LATEST intent is a pause — a surviving pause on one account
    // is not masked by a newer resume on another.
    const ownerPaused = [...latestByAccount.values()].some((row) => row?.action === 'pause');
    const state: WalletRuntimeState = ownerPaused
      ? 'paused_by_owner'
      : (settings?.parked ?? false) || governorParked
        ? 'parked_by_governor'
        : 'running';
    // RET-1012-G4: the drain switch (G2) — the strongest armed line across
    // the wallet's governed accounts (an armed switch wins; a bare line is
    // still shown). Nothing published ⇒ the field is OMITTED and the card
    // shows OFF rather than inventing a switch.
    let drainSwitch: WalletStateView['drain_switch'] = undefined;
    for (const account of accounts) {
      const view = manualDrainSwitchState(account);
      if (view.on) {
        drainSwitch = view;
        break;
      }
      if (view.line !== null && drainSwitch === undefined) drainSwitch = view;
    }
    return {
      wallet_id: wallet.id,
      name: wallet.name,
      state,
      daily_left_pct: null,
      weekly_left_pct: null,
      read_at: null,
      numbers_stale: true,
      last_intent: lastIntent
        ? {
            action: lastIntent.action,
            actor: lastIntent.actor,
            at: isoStamp(lastIntent.created_at),
          }
        : null,
      keys_active: keysActive,
      ...(drainSwitch !== undefined ? { drain_switch: drainSwitch } : {}),
    };
  }

  /** The wallet's current bindings, resolved against the registered keys. */
  private async bindingsOf(tenantId: string, walletId: string): Promise<WalletKeyBinding[]> {
    const members = await this.memberRepo.find({
      where: { wallet_id: walletId, tenant_id: tenantId },
    });
    if (members.length === 0) return [];
    const keys = await this.providerRepo.find({
      where: { tenant_id: tenantId },
      select: ['id', 'label', 'provider'],
    });
    const keyById = new Map(keys.map((k) => [k.id, k]));
    return members
      .map((m) => {
        const key = keyById.get(m.tenant_provider_id);
        return {
          room: roomOfLabel(key?.label ?? ''),
          tenant_provider_id: m.tenant_provider_id,
          label: key?.label ?? 'Unknown',
          provider: key?.provider ?? 'unknown',
        };
      })
      .sort((a, b) => a.room.localeCompare(b.room) || a.label.localeCompare(b.label));
  }

  /**
   * Apply the wallet's key bindings: the wallet ends up with EXACTLY these
   * keys. A key that moves to this wallet is detached from the wallet it was
   * on before (a key serves one wallet only).
   */
  private async applyBindings(
    tenantId: string,
    walletId: string,
    desired: Array<{ room: string; tenant_provider_id: string }>,
  ): Promise<void> {
    const wanted = new Set(desired.map((d) => d.tenant_provider_id));
    const current = await this.memberRepo.find({
      where: { wallet_id: walletId, tenant_id: tenantId },
    });
    for (const member of current) {
      if (!wanted.has(member.tenant_provider_id)) {
        await this.memberRepo.delete({
          wallet_id: walletId,
          tenant_provider_id: member.tenant_provider_id,
        });
      }
    }
    const have = new Set(current.map((m) => m.tenant_provider_id));
    const now = new Date().toISOString();
    for (const id of wanted) {
      if (have.has(id)) continue;
      // Detach from any other wallet first: one key serves one wallet.
      await this.memberRepo.delete({ tenant_provider_id: id });
      await this.memberRepo.insert(
        Object.assign(new WalletMember(), {
          wallet_id: walletId,
          tenant_provider_id: id,
          tenant_id: tenantId,
          created_at: now,
        }),
      );
    }
  }

  private toView(
    walletId: string,
    tenantId: string,
    row?: WalletSettings | null,
    bindings: WalletKeyBinding[] = [],
  ): WalletSettingsView {
    if (!row) {
      return {
        wallet_id: walletId,
        tenant_id: tenantId,
        drain_day_enabled: true,
        priority: 100,
        parked: false,
        kill_switch_fallback: false,
        daily_lines: null,
        reserve_pct: null,
        rollover_enabled: true,
        cross_class_pause: false,
        key_bindings: bindings,
        updated_at: null as unknown as string,
        updated_by_user_id: null,
      };
    }
    return {
      wallet_id: row.wallet_id,
      tenant_id: row.tenant_id,
      drain_day_enabled: row.drain_day_enabled,
      priority: row.priority,
      parked: row.parked,
      kill_switch_fallback: row.kill_switch_fallback,
      daily_lines: row.daily_lines ?? null,
      reserve_pct: row.reserve_pct ?? null,
      rollover_enabled: row.rollover_enabled ?? true,
      cross_class_pause: row.cross_class_pause ?? false,
      key_bindings: bindings,
      updated_at: row.updated_at,
      updated_by_user_id: row.updated_by_user_id ?? null,
    };
  }

  /** Validate the patch at the trust boundary; unknown fields are rejected. */
  private async validatePatch(
    tenantId: string,
    input: UpdateWalletSettingsInput,
  ): Promise<Partial<WalletSettingsView>> {
    const patch: Partial<WalletSettingsView> = {};
    if (input?.drain_day_enabled !== undefined) {
      if (typeof input.drain_day_enabled !== 'boolean') {
        throw new BadRequestException('drain_day_enabled must be a boolean');
      }
      patch.drain_day_enabled = input.drain_day_enabled;
    }
    if (input?.parked !== undefined) {
      if (typeof input.parked !== 'boolean')
        throw new BadRequestException('parked must be a boolean');
      patch.parked = input.parked;
    }
    if (input?.kill_switch_fallback !== undefined) {
      if (typeof input.kill_switch_fallback !== 'boolean') {
        throw new BadRequestException('kill_switch_fallback must be a boolean');
      }
      patch.kill_switch_fallback = input.kill_switch_fallback;
    }
    if (input?.rollover_enabled !== undefined) {
      if (typeof input.rollover_enabled !== 'boolean') {
        throw new BadRequestException('rollover_enabled must be a boolean');
      }
      patch.rollover_enabled = input.rollover_enabled;
    }
    if (input?.cross_class_pause !== undefined) {
      if (typeof input.cross_class_pause !== 'boolean') {
        throw new BadRequestException('cross_class_pause must be a boolean');
      }
      patch.cross_class_pause = input.cross_class_pause;
    }
    if (input?.priority !== undefined) {
      const priority = input.priority;
      if (typeof priority !== 'number' || !Number.isFinite(priority)) {
        throw new BadRequestException('priority must be a number');
      }
      if (priority < PRIORITY_MIN || priority > PRIORITY_MAX) {
        throw new BadRequestException(
          `priority must be between ${PRIORITY_MIN} and ${PRIORITY_MAX}`,
        );
      }
      patch.priority = Math.trunc(priority);
    }
    if (input?.reserve_pct !== undefined) {
      if (input.reserve_pct === null) {
        patch.reserve_pct = null;
      } else {
        const reserve = input.reserve_pct;
        if (typeof reserve !== 'number' || !Number.isFinite(reserve)) {
          throw new BadRequestException('reserve_pct must be a number');
        }
        if (reserve < 0 || reserve > 100) {
          throw new BadRequestException('reserve_pct must be between 0 and 100');
        }
        patch.reserve_pct = reserve;
      }
    }
    if (input?.daily_lines !== undefined) {
      patch.daily_lines = this.validateLines(input.daily_lines);
    }
    if (input?.key_bindings !== undefined) {
      patch.key_bindings = await this.validateBindings(tenantId, input.key_bindings);
    }
    return patch;
  }

  /** Key bindings must name registered keys of THIS tenant, one per room. */
  private async validateBindings(
    tenantId: string,
    raw: Array<{ room: string; tenant_provider_id: string }>,
  ): Promise<WalletKeyBinding[]> {
    if (!Array.isArray(raw)) throw new BadRequestException('key_bindings must be an array');
    const out: WalletKeyBinding[] = [];
    const seenRooms = new Set<string>();
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') {
        throw new BadRequestException('key_bindings entries must be objects');
      }
      const id = entry.tenant_provider_id;
      if (typeof id !== 'string' || id.trim() === '') {
        throw new BadRequestException('key_bindings.tenant_provider_id must be a key id');
      }
      const key = await this.providerRepo.findOne({ where: { id, tenant_id: tenantId } });
      if (!key) throw new BadRequestException(`Unknown provider key: ${id}`);
      const room = roomOfLabel(key.label);
      if (seenRooms.has(room)) {
        throw new BadRequestException(`Only one key per room is allowed (${room})`);
      }
      seenRooms.add(room);
      out.push({
        room,
        tenant_provider_id: id,
        label: key.label,
        provider: key.provider,
      });
    }
    return out.sort((a, b) => a.room.localeCompare(b.room));
  }

  private validateLines(raw: WalletDailyLines | null): WalletDailyLines | null {
    if (raw === null) return null;
    if (typeof raw !== 'object') throw new BadRequestException('daily_lines must be an object');
    const out: WalletDailyLines = {};
    for (const key of ['base_pct', 'rollover_pool_pct', 'floor_pct'] as const) {
      const value = raw[key];
      if (value === undefined || value === null) continue;
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new BadRequestException(`daily_lines.${key} must be a number`);
      }
      if (value < 0 || value > 100) {
        throw new BadRequestException(`daily_lines.${key} must be between 0 and 100`);
      }
      out[key] = value;
    }
    return out;
  }

  private differs(before: WalletSettingsView, after: WalletSettingsView): boolean {
    return (
      before.drain_day_enabled !== after.drain_day_enabled ||
      before.priority !== after.priority ||
      before.parked !== after.parked ||
      before.kill_switch_fallback !== after.kill_switch_fallback ||
      before.reserve_pct !== after.reserve_pct ||
      before.rollover_enabled !== after.rollover_enabled ||
      before.cross_class_pause !== after.cross_class_pause ||
      JSON.stringify(before.daily_lines ?? null) !== JSON.stringify(after.daily_lines ?? null) ||
      JSON.stringify(before.key_bindings ?? null) !== JSON.stringify(after.key_bindings ?? null)
    );
  }

  private summarize(before: WalletSettingsView, after: WalletSettingsView): string {
    const parts: string[] = [];
    if (before.drain_day_enabled !== after.drain_day_enabled) {
      parts.push(`drain_day_enabled ${before.drain_day_enabled} -> ${after.drain_day_enabled}`);
    }
    if (before.priority !== after.priority)
      parts.push(`priority ${before.priority} -> ${after.priority}`);
    if (before.parked !== after.parked) parts.push(`parked ${before.parked} -> ${after.parked}`);
    if (before.kill_switch_fallback !== after.kill_switch_fallback) {
      parts.push(
        `kill_switch_fallback ${before.kill_switch_fallback} -> ${after.kill_switch_fallback}`,
      );
    }
    if (before.reserve_pct !== after.reserve_pct) {
      parts.push(
        `reserve_pct ${before.reserve_pct ?? 'governor'} -> ${after.reserve_pct ?? 'governor'}`,
      );
    }
    if (before.rollover_enabled !== after.rollover_enabled) {
      parts.push(`rollover_enabled ${before.rollover_enabled} -> ${after.rollover_enabled}`);
    }
    if (before.cross_class_pause !== after.cross_class_pause) {
      parts.push(`cross_class_pause ${before.cross_class_pause} -> ${after.cross_class_pause}`);
    }
    if (JSON.stringify(before.daily_lines ?? null) !== JSON.stringify(after.daily_lines ?? null)) {
      parts.push('daily_lines updated');
    }
    if (
      JSON.stringify(before.key_bindings ?? null) !== JSON.stringify(after.key_bindings ?? null)
    ) {
      const names = after.key_bindings.map((b) => `${b.room}:${b.label}`).join(', ');
      parts.push(`key bindings updated (${names || 'none'})`);
    }
    return parts.length > 0 ? parts.join('; ') : 'settings updated';
  }
}

export interface WalletViewLite {
  id: string;
  name: string;
  color: string;
  member_keys: Array<{ tenant_provider_id: string; label: string; provider: string }>;
}
