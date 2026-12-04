import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Wallet, WalletMember } from '../../entities/wallet.entity';
import { TenantProvider } from '../../entities/tenant-provider.entity';
import { WalletSettings } from '../../entities/wallet-settings.entity';
import { WalletOwnerIntent } from '../../entities/wallet-owner-intent.entity';
import {
  epochMs,
  isoStamp,
  roomOfLabel,
  WALLET_INTENT_ACTIONS,
  WalletConsoleService,
} from './wallet-console.service';
import { canonicalWalletName } from './public-quota.service';
import {
  asBool,
  asNum,
  asStr,
  epochSecToIso,
  EnforceTickDoc,
  GovernorVerdictDoc,
  PaceSampleRow,
  ProviderClockLabel,
  ProviderClocksDoc,
  readCapApplierSample,
  readJsonSource,
  round2,
  SourceMeta,
  TickDecision,
  WalletRoutingStateDoc,
} from './overview-sources';

/**
 * The wallet-console overview feed (RET-856-A).
 *
 * ONE read-only feed carrying the governor's real numbers — left today,
 * verdict, provider-basis 5h/week, pace, reserve, rollover, routing —
 * for the three governed wallets (MAIN / BACKUP / MM). The fused console
 * page (RET-856-B) renders these; nothing here re-implements governor
 * math: every number is read from a published state file, every pct
 * block names its basis + read time, and every source failure degrades
 * to a per-source stale flag (never a placeholder, never a 500).
 *
 * Owner-only, like every other console surface: assertOwner gates the
 * whole feed. The reserve-unlock ACTION stays on the existing RET-776-B
 * owner-intent endpoint — this feed only points at it (Do-not-redo).
 */

/** A number block: the value plus where it came from and how fresh it is. */
export interface BasisBlock {
  basis: string;
  read_at: string | null;
  source: string;
  stale: boolean;
}

export interface FiveHRoomRow extends BasisBlock {
  label: string;
  pct_left: number | null;
  reset_at: string | null;
}

export interface FiveHBlock extends BasisBlock {
  /** Lowest headroom across the wallet's room keys (the binding room). */
  pct_left: number | null;
  reset_at: string | null;
  /** How the wallet-level number was chosen across rooms. */
  rule: string;
  rooms: FiveHRoomRow[];
  unavailable_reason: string | null;
}

export interface WeekBlock extends BasisBlock {
  pct_left: number | null;
  reset_at: string | null;
  /** 100 - pct_left — the SAME provider basis, never a gateway count. */
  spent_pct_provider: number | null;
  unavailable_reason: string | null;
}

export interface DayBlock extends BasisBlock {
  /** The governor's day line (v42 spendable today). */
  line_pct: number | null;
  spent_today_pct: number | null;
  /** LEFT TODAY — the owner's wallet number (not the day's room). */
  left_today_pct: number | null;
  own_reset_at: string | null;
  work_day_start_utc: string | null;
}

export interface ReserveBlock extends BasisBlock {
  locked_pct: number | null;
  unlocked_today_pct: number | null;
  unlocked_flag: boolean | null;
  unlocked_at: string | null;
  unlocked_day_number: number | null;
}

export interface RolloverBlock extends BasisBlock {
  pool_pct: number | null;
}

export interface PaceBlock extends BasisBlock {
  mode: string | null;
  target_pct_per_hour: number | null;
  window_end_at: string | null;
  window_minutes_left: number | null;
  /** The governor's own human basis string, verbatim. */
  basis_note: string | null;
  paused: boolean | null;
  dry_flag: boolean | null;
}

export type VerdictStatus = 'on' | 'parked' | 'halt' | 'owner_pause' | 'owner_drain';
export type ReasonClass =
  'ok' | 'line_empty' | 'window_empty' | 'owner_drain' | 'owner_pause' | 'halt';

export interface VerdictBlock extends BasisBlock {
  allow: boolean | null;
  halt: boolean | null;
  status: VerdictStatus;
  park_until: string | null;
  drain_until: string | null;
  reason_class: ReasonClass;
  /** The governor's reasons, verbatim (classification never hides text). */
  reason: string | null;
  owner_intent: { action: string | null; at: string | null; actor: string | null } | null;
  unavailable_reason: string | null;
}

export interface RoutingKeyRow {
  label: string;
  room: string;
  is_active: boolean;
}

export interface WalletOverview {
  wallet: string;
  wallet_id: string;
  color: string | null;
  account: string;
  settings_parked: boolean;
  five_h: FiveHBlock;
  week: WeekBlock;
  day: DayBlock;
  reserve: ReserveBlock;
  rollover: RolloverBlock;
  pace: PaceBlock;
  verdict: VerdictBlock;
  /**
   * The GATEWAY's attempted weekly count (retries at face value), exposed
   * under its own honest name and NEVER merged into the week bar (RET-856
   * accuracy receipt 1: one basis per bar).
   */
  attempted_week_pct_gateway: {
    pct: number | null;
    basis: string;
    read_at: string | null;
    source: string;
    stale: boolean;
  };
  routing_keys: RoutingKeyRow[];
  last_intent: { action: string; actor: string; at: string } | null;
  actions: {
    /**
     * The per-wallet "use today's reserve" action (scope add, owner order
     * msg 1577707414768324658). The manifest fork has NO owner-facing
     * reserve-unlock endpoint yet: the RET-776-B intent endpoint accepts
     * `pause|resume` ONLY (wallet-console.service.ts WALLET_INTENT_ACTIONS),
     * so advertising it here would be a path that cannot unlock (review
     * round 1). The feed therefore reports `available: false` with a
     * truthful note instead of a fake button, until the owner unlock
     * endpoint is published.
     */
    unlock_reserve_today: {
      available: boolean;
      method: 'POST' | null;
      endpoint_template: string | null;
      contract: string;
      /** Truthful note for the UI when available=false. */
      note: string | null;
    };
    /**
     * The owner intent endpoint that DOES exist (RET-776-B): pause|resume
     * only. Named so the UI can wire a real button.
     */
    owner_intent: {
      method: 'POST';
      endpoint_template: string;
      accepted_actions: string[];
      contract: string;
    };
  };
}

export interface ChainBlock extends BasisBlock {
  name: string;
  binding_wallet: string | null;
  /** The wallets the chain walks, verbatim (the verdict file's own array). */
  chain: string[] | null;
  measured_burn_pct_per_hour: number | null;
  even_pace_line_pct_per_hour: number | null;
}

export interface RoutingOverview {
  wallet_state: BasisBlock & {
    state: string | null;
    last_flip_at: string | null;
    flips_today: number | null;
    both_dry_pinged_at: string | null;
    unavailable_reason: string | null;
  };
  chains: {
    big: ChainBlock | null;
    volume: ChainBlock | null;
  };
  pace_sample: BasisBlock & {
    ts: string | null;
    pct_left: number | null;
    burn_per_min: number | null;
    budget_per_min: number | null;
    minutes_left: number | null;
    cap: number | null;
    unavailable_reason: string | null;
  };
}

export interface ArchitectBlock {
  wallet: string | null;
  locked: boolean | null;
  lockout_basis: string | null;
  read_at: string | null;
  source: string;
}

export interface WalletOverviewFeed {
  generated_at: string;
  tick_at: string | null;
  wallets: WalletOverview[];
  routing: RoutingOverview;
  architect: ArchitectBlock;
  meta: {
    tick_at: string | null;
    sources: Record<string, SourceMeta>;
  };
}

/** The ration document subtree the feed reads (last_status of ret670). */
interface RationDoc {
  updated_at?: number | null;
  last_status?: {
    at?: string | null;
    day_start_utc?: string | null;
    architect_wallet?: string | null;
    architect_locked?: boolean | null;
    architect_lockout_basis?: string | null;
    accounts?:
      Record<string, { decision?: Record<string, unknown> | null } | undefined> | undefined;
  } | null;
}

/** Fields the feed reads off the ration decision (all governor-published). */
interface RationDecision {
  allow: boolean | null;
  halt: boolean | null;
  paused_by_owner: boolean | null;
  owner_intent: { action: string | null; at: string | null; actor: string | null } | null;
  drain_window: boolean | null;
  drain_day: boolean | null;
  v42_parked: boolean | null;
  reasons: string[] | null;
  usable_pct: number | null;
  remaining_today_pct: number | null;
  spent_today_pct: number | null;
  v42_spendable_today_pct: number | null;
  v42_left_today_pct: number | null;
  v42_room_pct: number | null;
  v42_read_at: string | null;
  day_unlocks_at_iso: string | null;
  own_day_flip_at: string | null;
  rollover_pool_pct: number | null;
  pace_mode: string | null;
  pace_target_pct_per_hour: number | null;
  pace_window_end_epoch: number | null;
  pace_window_minutes_left: number | null;
  pace_basis: string | null;
  pace_paused: boolean | null;
  pace_dry_flag: boolean | null;
  reserve_locked_total_pct: number | null;
  reserve_unlocked_pct: number | null;
  reserve_unlocked_for_day: boolean | null;
  reserve_unlocked_at: number | null;
  reserve_unlocked_day_number: number | null;
}

const GOVERNOR_WALLETS = ['MAIN', 'BACKUP', 'MM'] as const;

/** Read the ration decision with every field the feed needs, safely. */
function parseRationDecision(raw: Record<string, unknown> | null | undefined): RationDecision {
  const d = raw ?? {};
  const intent = d.owner_intent as Record<string, unknown> | null | undefined;
  const reasons = Array.isArray(d.reasons)
    ? (d.reasons as unknown[]).map((r) => String(r)).filter((r) => r !== '')
    : null;
  return {
    allow: asBool(d.allow),
    halt: asBool(d.halt),
    paused_by_owner: asBool(d.paused_by_owner),
    owner_intent:
      intent && typeof intent === 'object'
        ? {
            action: asStr(intent.action),
            at: asStr(intent.at),
            actor: asStr(intent.actor),
          }
        : null,
    drain_window: asBool(d.drain_window),
    drain_day: asBool(d.drain_day),
    v42_parked: asBool(d.v42_parked),
    reasons,
    usable_pct: asNum(d.usable_pct),
    remaining_today_pct: asNum(d.remaining_today_pct),
    spent_today_pct: asNum(d.spent_today_pct),
    v42_spendable_today_pct: asNum(d.v42_spendable_today_pct),
    v42_left_today_pct: asNum(d.v42_left_today_pct),
    v42_room_pct: asNum(d.v42_room_pct),
    v42_read_at: asStr(d.v42_read_at),
    day_unlocks_at_iso: asStr(d.day_unlocks_at_iso),
    own_day_flip_at: asStr(d.own_day_flip_at),
    rollover_pool_pct: asNum(d.rollover_pool_pct),
    pace_mode: asStr(d.pace_mode),
    pace_target_pct_per_hour: asNum(d.pace_target_pct_per_hour),
    pace_window_end_epoch: asNum(d.pace_window_end_epoch),
    pace_window_minutes_left: asNum(d.pace_window_minutes_left),
    pace_basis: asStr(d.pace_basis),
    pace_paused: asBool(d.pace_paused),
    pace_dry_flag: asBool(d.pace_dry_flag),
    reserve_locked_total_pct: asNum(d.reserve_locked_total_pct),
    reserve_unlocked_pct: asNum(d.reserve_unlocked_pct),
    reserve_unlocked_for_day: asBool(d.reserve_unlocked_for_day),
    reserve_unlocked_at: asNum(d.reserve_unlocked_at),
    reserve_unlocked_day_number: asNum(d.reserve_unlocked_day_number),
  };
}

/**
 * Classify the tick's reasons text (RET-856 field map: line empty vs 5h
 * window empty). The verbatim text always rides along in `reason`, so the
 * UI never depends on this classification.
 */
export function classifyReasons(reasons: string[] | null): ReasonClass {
  const text = (reasons ?? []).join(' ').toLowerCase();
  // The governor's PARK directive ("out of TODAY's owner room", "left <= 0")
  // is a LINE exhaustion, not a window exhaustion — it wins the class.
  if (/(park directive|out of today|left today[^;]*<=\s*0|parked until)/.test(text)) {
    return 'line_empty';
  }
  if (/(no provider window|window)/.test(text) && /(empty|exhaust|dry|deplet|none)/.test(text)) {
    return 'window_empty';
  }
  if (/(line|allowance|daily|quota)/.test(text) && /(empty|exhaust|spent|deplet)/.test(text)) {
    return 'line_empty';
  }
  return 'halt';
}

/**
 * The owner's verdict pill: ON / parked until hh:mm / paused / draining /
 * halted.
 *
 * The PARKED branch comes FIRST (review round 1): the governor publishes a
 * parked wallet as `allow=false, halt=true, v42_parked=true` together with
 * `own_day_flip_at` — the instant the wallet is parked UNTIL. Classifying
 * that shape as a plain "halt" threw away the owner's most important KPI
 * ("parked until hh:mm SDQ"). Owner pause still wins over everything.
 */
export function classifyVerdict(
  allow: boolean | null,
  halt: boolean | null,
  pausedByOwner: boolean | null,
  drainWindow: boolean | null,
  drainDay: boolean | null,
  paceDry: boolean | null,
  parked: boolean | null,
  reasons: string[] | null,
): { status: VerdictStatus; reason_class: ReasonClass } {
  if (pausedByOwner === true) return { status: 'owner_pause', reason_class: 'owner_pause' };
  const draining = drainWindow === true || drainDay === true || paceDry === true;
  // An owner drain flag only means "draining" while the wallet may still
  // spend; a wallet the governor has parked (or halted) is not draining.
  if (draining && allow !== false) {
    return { status: 'owner_drain', reason_class: 'owner_drain' };
  }
  if (parked === true) {
    const cls = classifyReasons(reasons);
    // 'halt' = the reasons name no exhaustion class; a parked wallet is not
    // a fault, it is the governor waiting for the next day flip.
    return { status: 'parked', reason_class: cls === 'halt' ? 'ok' : cls };
  }
  if (halt === true || allow === false) {
    return { status: 'halt', reason_class: classifyReasons(reasons) };
  }
  return { status: 'on', reason_class: 'ok' };
}

@Injectable()
export class WalletOverviewService {
  private readonly logger = new Logger(WalletOverviewService.name);

  constructor(
    @InjectRepository(Wallet)
    private readonly walletRepo: Repository<Wallet>,
    @InjectRepository(WalletMember)
    private readonly memberRepo: Repository<WalletMember>,
    @InjectRepository(TenantProvider)
    private readonly providerRepo: Repository<TenantProvider>,
    @InjectRepository(WalletSettings)
    private readonly settingsRepo: Repository<WalletSettings>,
    @InjectRepository(WalletOwnerIntent)
    private readonly intentRepo: Repository<WalletOwnerIntent>,
    private readonly console: WalletConsoleService,
  ) {}

  /** The whole feed, owner-scoped. Read-only; never throws on state files. */
  async overview(tenantId: string, userId: string | null): Promise<WalletOverviewFeed> {
    await this.console.assertOwner(tenantId, userId);
    const nowMs = Date.now();

    const ration = readJsonSource<RationDoc>('ration', nowMs);
    const clocks = readJsonSource<ProviderClocksDoc>('providerClocks', nowMs);
    const tick = readJsonSource<EnforceTickDoc>('enforceTick', nowMs);
    const verdictDoc = readJsonSource<GovernorVerdictDoc>('governorVerdict', nowMs);
    const walletState = readJsonSource<WalletRoutingStateDoc>('walletState', nowMs);
    const paceSample = readCapApplierSample(nowMs);

    const lastStatus = ration.doc?.last_status ?? {};
    const rationAccounts = lastStatus.accounts ?? {};

    const wallets = await this.walletRepo.find({ where: { tenant_id: tenantId } });
    const governed = wallets
      .map((wallet) => ({ wallet, name: canonicalWalletName(wallet.name) }))
      .filter(
        (entry): entry is { wallet: Wallet; name: (typeof GOVERNOR_WALLETS)[number] } =>
          entry.name !== null && (GOVERNOR_WALLETS as readonly string[]).includes(entry.name),
      )
      .sort(
        (a, b) =>
          GOVERNOR_WALLETS.indexOf(a.name) - GOVERNOR_WALLETS.indexOf(b.name) ||
          a.wallet.name.localeCompare(b.wallet.name),
      );

    const members = await this.memberRepo.find({ where: { tenant_id: tenantId } });
    const keys = await this.providerRepo.find({ where: { tenant_id: tenantId } });
    const keyById = new Map(keys.map((k) => [k.id, k]));
    const membersByWallet = new Map<string, WalletMember[]>();
    for (const member of members) {
      const list = membersByWallet.get(member.wallet_id) ?? [];
      list.push(member);
      membersByWallet.set(member.wallet_id, list);
    }
    const settings = await this.settingsRepo.find({ where: { tenant_id: tenantId } });
    const parkedByWallet = new Map(settings.map((s) => [s.wallet_id, s.parked ?? false]));

    const walletRows: WalletOverview[] = [];
    for (const { wallet, name } of governed) {
      const memberList = membersByWallet.get(wallet.id) ?? [];
      const walletKeys = memberList
        .map((m) => keyById.get(m.tenant_provider_id))
        .filter((k): k is TenantProvider => !!k);
      const labels = [...new Set(walletKeys.map((k) => k.label))];
      // account := ration.account_by_key[label] — the ration file's own map.
      const accountByLabel = this.accountByKey(rationAccounts, labels);
      const accountNames = [
        ...new Set(Object.values(accountByLabel).filter((a): a is string => !!a)),
      ];
      const account = accountNames[0] ?? labels[0] ?? name.toLowerCase();
      if (accountNames.length === 0) {
        // No governed account behind this wallet (no ration mapping) — the
        // governor has no numbers for it; skip instead of serving nulls.
        this.logger.debug(
          `wallet-console overview: wallet ${wallet.name} maps to no ration account; skipped`,
        );
        continue;
      }

      const decision = parseRationDecision(rationAccounts[account]?.decision ?? null);
      walletRows.push(
        await this.buildWalletOverview({
          wallet,
          name,
          account,
          accounts: accountNames,
          labels,
          decision,
          clocks: clocks.doc?.wallets?.[account]?.labels ?? {},
          clocksMeta: clocks.meta,
          rationMeta: ration.meta,
          tickDecision: tick.doc?.last_decisions?.[account]?.decision ?? null,
          tickEntry: tick.doc?.last_decisions?.[account] ?? null,
          tickMeta: tick.meta,
          dayStartUtc: asStr(lastStatus.day_start_utc),
          parked: parkedByWallet.get(wallet.id) ?? false,
          keys: walletKeys,
        }),
      );
    }

    const tickAt = this.rationTickAt(ration.doc);
    return {
      generated_at: new Date(nowMs).toISOString(),
      tick_at: tickAt,
      wallets: walletRows,
      routing: this.buildRouting(verdictDoc, walletState, paceSample),
      architect: {
        wallet: asStr(lastStatus.architect_wallet),
        locked: asBool(lastStatus.architect_locked),
        lockout_basis: asStr(lastStatus.architect_lockout_basis),
        read_at: ration.meta.read_at,
        source: ration.meta.source,
      },
      meta: {
        tick_at: tickAt,
        sources: {
          ration: ration.meta,
          provider_clocks: clocks.meta,
          enforce_tick: tick.meta,
          governor_verdict: verdictDoc.meta,
          wallet_state: walletState.meta,
          cap_applier: paceSample.meta,
        },
      },
    };
  }

  /** ration.updated_at (epoch seconds) -> ISO; the feed's tick stamp. */
  private rationTickAt(doc: RationDoc | null): string | null {
    const n = asNum(doc?.updated_at);
    return n === null ? null : new Date(n * 1000).toISOString();
  }

  /** account_by_key for the wallet's labels, read off the ration accounts. */
  private accountByKey(
    accounts: NonNullable<NonNullable<RationDoc['last_status']>['accounts']>,
    labels: string[],
  ): Record<string, string | null> {
    const out: Record<string, string | null> = {};
    for (const label of labels) {
      out[label] = null;
    }
    for (const [account, entry] of Object.entries(accounts)) {
      const keys = (entry as { acct_keys?: unknown } | undefined)?.acct_keys;
      if (!Array.isArray(keys)) continue;
      for (const key of keys) {
        const label = String(key);
        if (label in out && out[label] === null) out[label] = account;
      }
    }
    return out;
  }

  private async buildWalletOverview(input: {
    wallet: Wallet;
    name: string;
    account: string;
    /** Every governed account behind the wallet (ration.account_by_key[label]). */
    accounts: string[];
    labels: string[];
    decision: RationDecision;
    clocks: Record<string, ProviderClockLabel>;
    clocksMeta: SourceMeta;
    rationMeta: SourceMeta;
    tickDecision: TickDecision | null;
    /** The tick's whole per-account entry (carries the gateway-attempted spent). */
    tickEntry: { decision?: TickDecision | null; spent_week_pct?: unknown } | null;
    tickMeta: SourceMeta;
    /** last_status.day_start_utc — the WORK-DAY start, never a wallet reset. */
    dayStartUtc: string | null;
    parked: boolean;
    keys: TenantProvider[];
  }): Promise<WalletOverview> {
    const { wallet, name, account, labels, decision } = input;

    // ---- 5h + week: the PROVIDER's own read, one basis per bar.
    const clockRows: Array<{ label: string; row: ProviderClockLabel }> = labels
      .map((label) => ({ label, row: input.clocks[label] }))
      .filter((r): r is { label: string; row: ProviderClockLabel } => !!r.row);
    const fiveH = this.buildFiveH(clockRows, labels, input.clocksMeta);
    const week = this.buildWeek(clockRows, labels, input.clocksMeta);

    // ---- day: the governor's v42 numbers (ration decision).
    const day: DayBlock = {
      line_pct: decision.v42_spendable_today_pct,
      spent_today_pct: decision.spent_today_pct,
      left_today_pct: decision.v42_left_today_pct,
      own_reset_at: decision.day_unlocks_at_iso ?? decision.own_day_flip_at,
      work_day_start_utc: null, // filled by the caller (last_status.day_start_utc)
      basis: 'governor-published v42 line (ret670 ration decision)',
      read_at: decision.v42_read_at ?? input.rationMeta.read_at,
      source: input.rationMeta.source,
      stale: input.rationMeta.stale,
    };

    // ---- reserve: locked vs unlocked TODAY (the scope-add fields ride on
    // the same governor publication, RET-857).
    const reserve: ReserveBlock = {
      locked_pct: decision.reserve_locked_total_pct,
      unlocked_today_pct: decision.reserve_unlocked_pct,
      unlocked_flag: decision.reserve_unlocked_for_day,
      unlocked_at: epochSecToIso(decision.reserve_unlocked_at),
      unlocked_day_number: decision.reserve_unlocked_day_number,
      basis: 'governor-published reserve fields (ret670 ration decision)',
      read_at: input.rationMeta.read_at,
      source: input.rationMeta.source,
      stale: input.rationMeta.stale,
    };

    const rollover: RolloverBlock = {
      pool_pct: decision.rollover_pool_pct,
      basis: 'governor-published rollover pool (ret670 ration decision)',
      read_at: input.rationMeta.read_at,
      source: input.rationMeta.source,
      stale: input.rationMeta.stale,
    };

    // ---- pace: the governor's per-wallet pace publication (RET-857).
    const pace: PaceBlock = {
      mode: decision.pace_mode,
      target_pct_per_hour: decision.pace_target_pct_per_hour,
      window_end_at: epochSecToIso(decision.pace_window_end_epoch),
      window_minutes_left: decision.pace_window_minutes_left,
      basis_note: decision.pace_basis,
      paused: decision.pace_paused,
      dry_flag: decision.pace_dry_flag,
      basis: 'governor-published pace fields (ret670 ration decision)',
      read_at: input.rationMeta.read_at,
      source: input.rationMeta.source,
      stale: input.rationMeta.stale,
    };

    // ---- verdict: the TICK's decision (never re-derived here); the ration
    // decision is the honest fallback source when the tick is dark.
    const verdict = this.buildVerdict(
      input.tickDecision,
      decision,
      input.tickMeta,
      input.rationMeta,
    );

    // ---- routing keys: tenant_providers.is_active per member key.
    const routing_keys: RoutingKeyRow[] = input.keys.map((key) => ({
      label: key.label,
      room: roomOfLabel(key.label),
      is_active: key.is_active === true,
    }));

    // ---- last owner intent (RET-776-B): read-only here; the write stays
    // on the existing POST /api/v1/wallets/:id/intent endpoint.
    const last_intent = await this.lastIntentFor(input.accounts);

    return {
      wallet: name,
      wallet_id: wallet.id,
      color: wallet.color ?? null,
      account,
      settings_parked: input.parked,
      five_h: fiveH,
      week,
      day: { ...day, work_day_start_utc: input.dayStartUtc },
      reserve,
      rollover,
      pace,
      verdict,
      attempted_week_pct_gateway: {
        pct: asNum(input.tickEntry?.spent_week_pct),
        basis:
          'gateway-attempted weekly count (ret670-enforce-tick entry; retries at face value) — NOT the week bar',
        read_at: input.tickMeta.read_at,
        source: input.tickMeta.source,
        stale: input.tickMeta.stale,
      },
      routing_keys,
      last_intent,
      actions: {
        // The reserve-unlock action has NO endpoint in this fork: the
        // RET-776-B intent endpoint accepts pause|resume only, so a button
        // pointing at it could never unlock. The feed says so truthfully
        // (review round 1) and names the endpoint that DOES exist.
        unlock_reserve_today: {
          available: false,
          method: null,
          endpoint_template: null,
          contract:
            'no owner-facing reserve-unlock endpoint exists in this fork yet; the governor widens the line on its next status read once the owner unlock is recorded. This feed never advertises a path that cannot unlock',
          note: "the wallet's own intent endpoint accepts only pause|resume, so it cannot unlock today's reserve — the button stays hidden until the owner unlock endpoint is published",
        },
        owner_intent: {
          method: 'POST',
          endpoint_template: '/api/v1/wallets/{wallet_id}/intent',
          accepted_actions: [...WALLET_INTENT_ACTIONS],
          contract:
            'existing RET-776-B owner-intent endpoint (idempotent; returns the new state + read time) — actions: pause, resume',
        },
      },
    };
  }

  /**
   * The verdict block. Primary source: the enforce-tick decision (the
   * governor's own verdict, verbatim). When the tick file is dark, the
   * ration decision's own verdict fields serve with the fallback named —
   * the feed never re-implements the governor's math in either case.
   */
  private buildVerdict(
    tickDecision: TickDecision | null,
    rationDecision: RationDecision,
    tickMeta: SourceMeta,
    rationMeta: SourceMeta,
  ): VerdictBlock {
    const d = tickDecision
      ? {
          allow: asBool(tickDecision.allow),
          halt: asBool(tickDecision.halt),
          paused_by_owner: asBool(tickDecision.paused_by_owner),
          drain_window: asBool(tickDecision.drain_window),
          drain_day: asBool(tickDecision.drain_day),
          parked: asBool(tickDecision.v42_parked) ?? asBool(tickDecision.v41_parked),
          reasons: Array.isArray(tickDecision.reasons)
            ? (tickDecision.reasons as unknown[]).map((r) => String(r)).filter((r) => r !== '')
            : null,
          park_until: asStr(tickDecision.own_day_flip_at),
          owner_intent: tickDecision.owner_intent
            ? {
                action: asStr(tickDecision.owner_intent.action),
                at: asStr(tickDecision.owner_intent.at),
                actor: asStr(tickDecision.owner_intent.actor),
              }
            : null,
          read_at: tickMeta.read_at,
          source: tickMeta.source,
          stale: tickMeta.stale,
          unavailable_reason: null,
        }
      : {
          allow: rationDecision.allow,
          halt: rationDecision.halt,
          paused_by_owner: rationDecision.paused_by_owner,
          drain_window: rationDecision.drain_window,
          drain_day: rationDecision.drain_day,
          parked: rationDecision.v42_parked,
          reasons: rationDecision.reasons,
          park_until: rationDecision.own_day_flip_at ?? rationDecision.day_unlocks_at_iso,
          owner_intent: rationDecision.owner_intent,
          read_at: rationMeta.read_at,
          source: rationMeta.source,
          stale: rationMeta.stale,
          unavailable_reason: tickMeta.available
            ? null
            : `enforce tick unavailable (${tickMeta.unavailable_reason}); serving the ration decision's verdict fields`,
        };
    const { status, reason_class } = classifyVerdict(
      d.allow,
      d.halt,
      d.paused_by_owner,
      d.drain_window,
      d.drain_day,
      rationDecision.pace_dry_flag,
      d.parked,
      d.reasons,
    );
    return {
      allow: d.allow,
      halt: d.halt,
      status,
      park_until: status === 'parked' ? d.park_until : null,
      drain_until:
        d.drain_window === true || d.drain_day === true || rationDecision.pace_dry_flag === true
          ? epochSecToIso(rationDecision.pace_window_end_epoch)
          : null,
      reason_class,
      reason: d.reasons && d.reasons.length > 0 ? d.reasons.join(' | ') : null,
      owner_intent: d.owner_intent,
      basis:
        tickDecision !== null
          ? 'governor tick decision, verbatim (ret670-enforce-tick)'
          : 'governor ration decision fields, verbatim (ret670 ration; tick dark)',
      read_at: d.read_at,
      source: d.source,
      stale: d.stale,
      unavailable_reason: d.unavailable_reason,
    };
  }

  /** Wallet-level 5h = the binding room (lowest headroom) across the wallet's keys. */
  private buildFiveH(
    rows: Array<{ label: string; row: ProviderClockLabel }>,
    labels: string[],
    clocksMeta: SourceMeta,
  ): FiveHBlock {
    const rooms: FiveHRoomRow[] = rows.map(({ label, row }) => ({
      label,
      pct_left: asNum(row.five_h_pct_left),
      reset_at: asStr(row.five_h_reset_at),
      basis: 'provider-own (z.ai read)',
      read_at: asStr(row.seen_at) ?? clocksMeta.read_at,
      source: clocksMeta.source,
      stale: clocksMeta.stale,
    }));
    const withPct = rooms.filter((r) => r.pct_left !== null);
    const binding =
      withPct.length > 0 ? withPct.reduce((a, b) => (a.pct_left! <= b.pct_left! ? a : b)) : null;
    return {
      pct_left: binding ? binding.pct_left : null,
      reset_at: binding ? binding.reset_at : null,
      rule:
        rows.length > 0
          ? "lowest headroom across the wallet's room keys"
          : 'no room key matched the provider clock labels',
      rooms,
      basis: 'provider-own (z.ai read), provider-clocks.json',
      read_at:
        rooms.length > 0
          ? rooms
              .map((r) => r.read_at)
              .sort()
              .at(-1)!
          : clocksMeta.read_at,
      source: clocksMeta.source,
      stale: clocksMeta.stale,
      unavailable_reason:
        withPct.length > 0
          ? null
          : `provider-clocks: no fresh reading for labels (${labels.join(', ') || 'none'})`,
    };
  }

  /** Wallet-level week = the binding room (lowest weekly headroom); spent stays provider-anchored. */
  private buildWeek(
    rows: Array<{ label: string; row: ProviderClockLabel }>,
    labels: string[],
    clocksMeta: SourceMeta,
  ): WeekBlock {
    const withPct = rows
      .map(({ label, row }) => ({
        label,
        pct_left: asNum(row.weekly_pct_left),
        reset_at: asStr(row.weekly_reset_at),
        seen_at: asStr(row.seen_at),
      }))
      .filter((r) => r.pct_left !== null);
    const binding =
      withPct.length > 0 ? withPct.reduce((a, b) => (a.pct_left! <= b.pct_left! ? a : b)) : null;
    return {
      pct_left: binding ? binding.pct_left : null,
      reset_at: binding ? binding.reset_at : null,
      spent_pct_provider: binding ? round2(100 - binding.pct_left!) : null,
      basis:
        'provider-own (z.ai read); spent = 100 - weekly left, SAME basis, never a gateway count',
      read_at: binding ? (binding.seen_at ?? clocksMeta.read_at) : clocksMeta.read_at,
      source: clocksMeta.source,
      stale: clocksMeta.stale,
      unavailable_reason:
        binding !== null
          ? null
          : `provider-clocks: no weekly reading for labels (${labels.join(', ') || 'none'})`,
    };
  }

  /**
   * The newest intent row across the wallet's GOVERNED accounts — the same
   * account set the RET-776-B writer resolves (ration.account_by_key[label],
   * never the wallet id or the key label; WalletMember carries no account
   * column). Read-only: the write stays on the intent endpoint.
   */
  private async lastIntentFor(
    accounts: string[],
  ): Promise<{ action: string; actor: string; at: string } | null> {
    if (accounts.length === 0) return null;
    let newest: WalletOwnerIntent | null = null;
    for (const account of accounts) {
      const row = await this.intentRepo.findOne({
        where: { account },
        order: { created_at: 'DESC' },
      });
      if (row && (newest === null || epochMs(row.created_at) > epochMs(newest.created_at))) {
        newest = row;
      }
    }
    return newest
      ? { action: newest.action, actor: newest.actor, at: isoStamp(newest.created_at) }
      : null;
  }

  private buildRouting(
    verdictDoc: { meta: SourceMeta; doc: GovernorVerdictDoc | null },
    walletState: { meta: SourceMeta; doc: WalletRoutingStateDoc | null },
    paceSample: { meta: SourceMeta; doc: PaceSampleRow | null },
  ): RoutingOverview {
    const chainBlock = (
      name: string,
      meta: SourceMeta,
      row?: NonNullable<GovernorVerdictDoc['lane_chains']>[string],
    ): ChainBlock | null => {
      if (!row) return null;
      return {
        name,
        binding_wallet: asStr(row.binding_wallet),
        chain: Array.isArray(row.chain) ? row.chain.map((w) => String(w)) : null,
        measured_burn_pct_per_hour: asNum(row.measured_burn_pct_per_hour),
        even_pace_line_pct_per_hour: asNum(row.even_pace_line_pct_per_hour),
        basis: 'governor verdict lane chains, verbatim (ret670-verdict.json)',
        read_at: meta.read_at,
        source: meta.source,
        stale: meta.stale,
      };
    };
    const lanes = verdictDoc.doc?.lane_chains ?? {};
    const sample = paceSample.doc;
    return {
      wallet_state: {
        state: asStr(walletState.doc?.state),
        last_flip_at: asStr(walletState.doc?.last_flip_at),
        flips_today: asNum(walletState.doc?.flips_today),
        both_dry_pinged_at: asStr(walletState.doc?.both_dry_pinged_at),
        unavailable_reason: walletState.meta.available ? null : walletState.meta.unavailable_reason,
        basis: 'fleet routing state, verbatim (ret844-wallet-state.json)',
        read_at: walletState.meta.read_at,
        source: walletState.meta.source,
        stale: walletState.meta.stale,
      },
      chains: {
        big: chainBlock('big', verdictDoc.meta, lanes['big']),
        volume: chainBlock('volume', verdictDoc.meta, lanes['volume']),
      },
      pace_sample: {
        ts: sample ? asStr(sample.ts) : null,
        pct_left: sample ? asNum(sample.pct_left) : null,
        burn_per_min: sample ? asNum(sample.burn_per_min) : null,
        budget_per_min: sample ? asNum(sample.budget_per_min) : null,
        minutes_left: sample ? asNum(sample.minutes_left) : null,
        cap: sample ? asNum(sample.cap) : null,
        unavailable_reason: paceSample.meta.available ? null : paceSample.meta.unavailable_reason,
        basis: 'latest ret854 pace_sample row (5h burn vs budget)',
        read_at: paceSample.meta.read_at,
        source: paceSample.meta.source,
        stale: paceSample.meta.stale,
      },
    };
  }
}
