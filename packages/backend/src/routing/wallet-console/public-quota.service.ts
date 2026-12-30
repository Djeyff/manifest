import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { readFileSync, renameSync, writeFileSync } from 'fs';
import { ZaiQuotaService } from '../zai-quota/zai-quota.service';
import { ZaiQuotaSnapshot } from '../zai-quota/zai-quota-monitor';
import { readGeminiCounter } from './gemini-counter';
import { readRationState, type RationDecision, type RationState } from './ration-state';
import { readCompactionHealth, CompactionHealth } from './compaction-health';
import { readAlibabaCreditsReading, type AlibabaCreditsReading } from './alibaba-credits';
import { ALIBABA_QUOTA_SOURCE } from '../zai-quota/alibaba-quota-monitor';
import { OPENAI_QUOTA_SOURCE } from '../zai-quota/openai-quota-monitor';
import { Wallet, WalletMember } from '../../entities/wallet.entity';
import { WalletSettings } from '../../entities/wallet-settings.entity';
import { TenantProvider } from '../../entities/tenant-provider.entity';
import { QUOTA_STALE_AFTER_MS } from './quota-board.service';
import { WORKING_DAY_HOURS } from './budget-daily.service';
import { WalletOverridesService, type ActiveOverridesSnapshot } from './wallet-overrides.service';

/**
 * Public quota feed (ret500-nodupe).
 *
 * The always-served mirror of the owner console's maths: `GET /quota.json`
 * feeds the public `/quota` page and the owner's local quota app. Reading
 * quota NEVER depends on key active-state — parking affects ROUTING, not
 * READING — so a parked wallet keeps its row: day numbers come from the
 * published governor state (independent of key state), provider-own readings
 * come from the quota feed, and when the feed does not carry a wallet (the
 * parked-key blindness this card exists to fix) the wallet's LAST KNOWN
 * values are served WITH `stale: true` + `polled_at`. The feed never 404s,
 * never blanks, and never hides a parked wallet.
 *
 * No auth, no secrets: percentages and wallet names only — no key labels,
 * no account ids, no tenant ids, no key material.
 */

/** The canonical wallet rows this surface serves (wallet NAMES, not key labels). */
export const PUBLIC_WALLET_NAMES = ['MAIN', 'MM', 'BACKUP'] as const;
export type PublicWalletName = (typeof PUBLIC_WALLET_NAMES)[number];

/** Pace status against an even spread of today's line over the working day. */
export type PublicPace = 'ON_PACE' | 'SLOW' | 'FAST';

/** Independent per-wallet cycle pace gear (RET-1448). */
export type WalletPaceGear = 'cruise' | 'normal' | 'conserve';

export interface WalletPaceSummary {
  expected_left_pct: number | null;
  margin_pct: number | null;
  pace_gear: WalletPaceGear | null;
}

/**
 * Pure per-wallet cycle pace calculator (RET-1448).
 * Computed strictly independently per wallet so Alibaba (30-day pool) can be
 * in `cruise` while OpenAI (7-day pool) is in `conserve` simultaneously.
 */
export function computeWalletPaceGear(params: {
  actualLeftPct: number | null | undefined;
  remainingDays: number | null | undefined;
  totalDays: number | null | undefined;
  exemptDailyQuota?: boolean;
}): WalletPaceSummary {
  const { actualLeftPct, remainingDays, totalDays, exemptDailyQuota = false } = params;
  if (
    typeof actualLeftPct !== 'number' ||
    !Number.isFinite(actualLeftPct) ||
    typeof remainingDays !== 'number' ||
    !Number.isFinite(remainingDays) ||
    typeof totalDays !== 'number' ||
    !Number.isFinite(totalDays) ||
    totalDays <= 0
  ) {
    return {
      expected_left_pct: null,
      margin_pct: null,
      pace_gear: exemptDailyQuota ? 'cruise' : null,
    };
  }
  const clampedRemaining = Math.max(0, Math.min(totalDays, remainingDays));
  const expectedLeftPct = Math.round(((100 * clampedRemaining) / totalDays) * 100) / 100;
  const marginPct = Math.round((actualLeftPct - expectedLeftPct) * 100) / 100;
  const paceGear: WalletPaceGear =
    exemptDailyQuota || marginPct >= 8 ? 'cruise' : marginPct < -5 ? 'conserve' : 'normal';
  return {
    expected_left_pct: expectedLeftPct,
    margin_pct: marginPct,
    pace_gear: paceGear,
  };
}

/** Burn ≥15% faster than even spread is FAST; ≥15% slower is SLOW. */
const PACE_FAST_RATIO = 1.15;
const PACE_SLOW_RATIO = 0.85;
/** Below this expected burn (% points) the day is too young to call a pace. */
const PACE_MIN_EXPECTED_PCT = 0.5;

/** Where the last-known rows persist (env-overridable, like the ration file). */
export const PUBLIC_QUOTA_FILE_DEFAULT = '/opt/data/shared/state/ret500-quota-last-known.json';

export function publicQuotaFilePath(): string {
  return process.env.MANIFEST_PUBLIC_QUOTA_FILE ?? PUBLIC_QUOTA_FILE_DEFAULT;
}

/** The formula strip terms — the governor's own published components. */
export interface PublicQuotaFormula {
  label: 'allowed today';
  base_pct: number | null;
  reserve_pct: number | null;
  rollover_pool_pct: number | null;
  floor_pct: number | null;
  allowed_today_pct: number | null;
}

/** One wallet row of the public feed (wallet grain, no key details). */
export interface PublicQuotaWallet {
  /** Base wallet name (MAIN / MM / BACKUP). */
  name: PublicWalletName;
  /** Display form, e.g. `MAIN (Z.AI Max)`. */
  display_name: string;
  /** Provider plan this wallet draws from (the stable `source` contract). */
  source: 'zai-coding-plan' | 'minimax-token-plan' | 'mixed';
  /** True when the wallet is parked — the row still shows, never hidden. */
  parked: boolean;
  /** True when the governor (or a console park) halts the wallet today. */
  halted: boolean;
  /** Progress bar inputs: used vs allowed today (% of the weekly pool). */
  used_today_pct: number | null;
  allowed_today_pct: number | null;
  /** Provider-own weekly window. */
  weekly_pct_left: number | null;
  weekly_reset_at: string | null;
  /** Provider-own 5h window (the shortest line the wallet actually draws on). */
  five_h_pct_left: number | null;
  five_h_reset_at: string | null;
  /** Governor-published share of the weekly pool already spent. */
  weekly_spent_pct: number | null;
  /** The wallet's OWN ration day number (1-based, the governor's own clock). */
  day_number: number | null;
  /** The wallet's own ration day index (0-based within the ration week). */
  day_index: number | null;
  /** UTC clock the ration day starts at (the daily reset clock). */
  day_start_utc: string | null;
  /** The wallet's own provider-own week reset anchor (its own week clock). */
  week_reset_at: string | null;
  /** The governor's ration model label, verbatim. */
  ration_model: string | null;
  /** Pace vs even spread + projection (server-computed, never client maths). */
  pace: PublicPace | null;
  pace_pct_per_h: number | null;
  projected_end_pct: number | null;
  working_hours_left: number | null;
  /** Human projection line, e.g. `at this pace: line reached in ~7.3h`. */
  projection: string | null;
  /** The arithmetic spelled out: base + reserve + rollover − floor = allowed. */
  formula: PublicQuotaFormula;
  /** True when any number in this row is a last-known value, not a live read. */
  stale: boolean;
  /** ISO instant of the freshest reading this row was built from. */
  polled_at: string | null;
  /** False only when nothing is known at all (no live read AND no last-known). */
  published: boolean;
  /** Why a row is stale / unpublished (honesty note for the page). */
  note: string | null;
  /** Wallet colour chip from the DB. */
  color: string | null;
}

/**
 * RET-811-A — the v2 card feed.
 *
 * ADDITIVE: the v1 `wallets` map stays byte-compatible (same keys, same
 * values) so the installed app and any existing consumer keep working.
 * `wallets_v2` is the card view the owner asked for: one entry per WALLET
 * (MAIN, BACKUP, MM, GEMINI) carrying the day maths spelled out, the 5-hour
 * and weekly windows, pace, and — for GEMINI — OUR OWN request counter
 * instead of an invented percentage.
 */
export interface PublicQuotaWalletV2 {
  /** MAIN / BACKUP / MM / GEMINI. */
  name: string;
  /** The provider plan this wallet draws from. */
  plan_name: string;
  /** Provider-own source tag (GEMINI: `google-ai-pro`). */
  source: string;
  /** Used share of today's allowance (%). */
  used_today_pct: number | null;
  /** Allowed today (%). */
  allowed_today_pct: number | null;
  /** The 10% base of the day's line. */
  base_pct: number | null;
  /** Today's locked reserve inside the line. */
  reserve_today_pct: number | null;
  /** Chained rollover pool inside the line. */
  rollover_pct: number | null;
  /** ISO instant the wallet's own day resets (its own anchor). */
  day_resets_at: string | null;
  /** Used share of the 5-hour window (%). */
  five_h_used_pct: number | null;
  /** ISO instant the 5-hour window resets. */
  five_h_resets_at: string | null;
  /** Which aggregation rule produced `five_h_used_pct`. */
  five_h_rule: string;
  /** Used share of the weekly window (%). */
  weekly_used_pct: number | null;
  /** Share of the week still left (%). */
  weekly_pct_left: number | null;
  /** ISO instant the week resets. */
  weekly_resets_at: string | null;
  /** ON_PACE / SLOW / FAST (null when unknown). */
  pace: PublicPace | null;
  /** True when the wallet is parked. */
  parked: boolean;
  /** True when any number is last-known rather than a live read. */
  stale: boolean;
  /** ISO instant of the freshest reading. */
  polled_at: string | null;
  /** False when the provider exposes no quota percentage (we serve a counter). */
  limit_exposed: boolean;
  /** OUR counter (requests) — present when the provider exposes no percentage. */
  counter: { today: number; five_h: number; week: number } | null;
  /** Human note (why a number is missing, where the counter comes from). */
  note: string | null;
  /** RET-1008-A display form (`ALIBABA (Qwen Personal Pro)`). */
  display_name: string;
  /** Wallet colour chip from the DB (ALIBABA: null — no DB wallet row). */
  color: string | null;
  /** True when the card carries at least one real reading (v1 semantics). */
  published: boolean;
  /**
   * RET-1008-A: headroom over the wallet's WHOLE pool, % (weekly gauge for
   * MAIN/BACKUP/MM, monthly credit pool for ALIBABA). NULL when the reading
   * is lost — never a stale number, never a zero.
   */
  left_overall_pct: number | null;
  /** Card alias of `left_overall_pct` (RET-1008-A DoD name). */
  left_overall: number | null;
  /**
   * RET-1008-A: today's allowance in `allocation_unit` (percent points of
   * the pool, or credits for ALIBABA). NULL when the reading is lost or the
   * source has not published it yet.
   */
  today_allocation: number | null;
  /** RET-1008-A: today's consumption in `allocation_unit`. */
  today_used: number | null;
  /** RET-1008-A: today's allowance still unspent in `allocation_unit`. */
  today_left: number | null;
  /** Card alias of `today_left` (RET-1008-A DoD name). */
  left_today: number | null;
  /** RET-1008-A owner bar: today_left ÷ today_allocation × 100 (100 = untouched). */
  left_today_pct: number | null;
  /** Unit of today_allocation / today_used / today_left. */
  allocation_unit: 'percent' | 'credits';
  /** Cumulative locked reserve (display only), % of the pool. */
  reserve_locked: number | null;
  /** Reserve unlocked for TODAY (additive when > 0), % of the pool. */
  reserve_unlockable: number | null;
  /** Human card state (running | parked | halted | no_data | reading lost). */
  state: string;
  /** Same state in the design-enum form (never the `reading lost` literal). */
  state_code: 'running' | 'parked' | 'halted' | 'no_data' | 'error';
  /** ISO instant today's allowance unlocks/resets (the wallet's own clock). */
  unlocks_at: string | null;
  /** ISO instant of the freshest reading these numbers were read at. */
  last_reading_at: string | null;
  /** Read error class (e.g. console_session_expired); null when healthy. */
  error: string | null;
  /** Human-readable Priority Fast Mode status line when active (owner timezone). */
  priority_fast_label?: string | null;
  /** Independent per-wallet cycle pace fields (RET-1448). */
  expected_left_pct?: number | null;
  margin_pct?: number | null;
  pace_gear?: WalletPaceGear | null;
  /** True when Alibaba peak-hours bypass (20:00–10:00 AST) override is active (RET-1448). */
  bypass_peak_hours?: boolean;
}

export interface PublicQuotaFeed {
  /** Keyed by wallet name — MAIN / MM / BACKUP always present. */
  wallets: Record<PublicWalletName, PublicQuotaWallet>;
  /** RET-811-A: the four wallet cards (MAIN, BACKUP, MM, GEMINI). */
  wallets_v2: PublicQuotaWalletV2[];
  /** The governor tick this feed's day maths ride on. */
  tick_at: string | null;
  generated_at: string;
  /** True when the live provider poll failed and last snapshots were used. */
  stale: boolean;
  polled_at: string | null;
  /** Governor state availability, verbatim. */
  ration_available: boolean;
  ration_unavailable_reason: string | null;
  /** OPTIONAL: the standing compaction-quality-gate state (RET-500). */
  compaction_health?: CompactionHealth;
  /** Unified live cockpit overrides snapshot (0ms UI reflection). */
  active_overrides?: ActiveOverridesSnapshot['active_overrides'];
  /** Whole-Factory Priority Fast Mode state. */
  factory_priority_fast?: ActiveOverridesSnapshot['factory_priority_fast'];
}

const GOVERNOR_MAX_AGE_MS = 10 * 60 * 1000;
const RETIRED_PUBLIC_WALLETS = new Set(['MAIN', 'BACKUP']);

interface GovernorDailyBlock {
  day_number?: number;
  total_days?: number;
  remaining_days?: number;
  base_pct?: number;
  rollover_pct?: number;
  reserve_locked_pct?: number;
  reserve_unlocked_pct?: number;
  today_allocation_pct?: number;
  today_used_pct?: number;
  today_left_pct?: number;
  left_today_share_pct?: number;
  day_resets_at?: string;
}

interface FreshGovernorDoc {
  ts?: string;
  generated_at_epoch?: number;
  factory_priority_fast?: ActiveOverridesSnapshot['factory_priority_fast'];
  overrides?: {
    openai_weekly_unleash?: { active?: boolean; floor_pct?: number };
  };
  wallets?: {
    openai?: { allow?: boolean; halt?: boolean; daily?: GovernorDailyBlock };
    alibaba?: { allow?: boolean; halt?: boolean; daily?: GovernorDailyBlock };
  };
}

function readFreshGovernorDoc(nowMs: number): FreshGovernorDoc | null {
  const paths = [
    process.env.MANIFEST_WALLET_GOVERNOR_FILE ?? '/data/request-recordings/wallet-governor.json',
    '/opt/data/shared/state/wallet-governor.json',
  ];
  for (const p of paths) {
    try {
      const doc = JSON.parse(readFileSync(p, 'utf8')) as FreshGovernorDoc;
      const genMs =
        typeof doc.generated_at_epoch === 'number' && Number.isFinite(doc.generated_at_epoch)
          ? doc.generated_at_epoch * 1000
          : typeof doc.ts === 'string'
            ? Date.parse(doc.ts)
            : NaN;
      if (
        Number.isFinite(genMs) &&
        nowMs - genMs <= GOVERNOR_MAX_AGE_MS &&
        nowMs - genMs >= -120_000
      ) {
        return doc;
      }
    } catch {
      // ignore missing/unreadable candidate
    }
  }
  return null;
}

function ensureFutureIso(
  candidate: string | null | undefined,
  nowMs: number,
  fallbackIso: string,
): string {
  if (typeof candidate === 'string' && candidate.trim()) {
    const ms = Date.parse(candidate);
    if (Number.isFinite(ms) && ms > nowMs) {
      return new Date(ms).toISOString();
    }
  }
  return fallbackIso;
}

/** A canonical wallet the pinned tenant owns, with its live row inputs. */
interface PublicWalletEntry {
  name: PublicWalletName;
  walletId: string;
  color: string | null;
  parked: boolean;
  priority: number;
  memberKeys: Array<{ label: string; provider: string }>;
  accountNames: string[];
}

interface OpenAiDayAnchor {
  reset_at: string;
  day_number: number;
  day_start_left_pct: number;
}

/** Persisted last-known row (what the feed serves when a wallet drops out). */
interface LastKnownFile {
  saved_at: string;
  wallets: Partial<Record<PublicWalletName, { row: PublicQuotaWallet; at: string }>>;
  openai_day_anchor?: OpenAiDayAnchor | null;
}

/**
 * Canonical wallet key for a DB wallet name.
 *
 * The owner's wallet rows are named for display ("MAIN (Z.AI Max)",
 * "MM (MiniMax)", "BACKUP (Z.AI Pro)"), while the canonical keys this
 * surface serves are MAIN / MM / BACKUP. Strip a trailing parenthetical
 * qualifier before comparing, so the display name in the DB never blanks the
 * row. Display names themselves stay untouched (see `displayNameOf`).
 */
export function canonicalWalletName(raw: string | null | undefined): PublicWalletName | null {
  const base = (raw ?? '')
    .trim()
    .replace(/\s*\([^)]*\)\s*$/, '')
    .trim()
    .toUpperCase();
  return (PUBLIC_WALLET_NAMES as readonly string[]).includes(base)
    ? (base as PublicWalletName)
    : null;
}

/** Display form: `MAIN (Z.AI Max)` / `MM (MiniMax)` / `BACKUP (Z.AI Pro)`. */
const PLAN_BY_NAME: Record<string, string> = {
  MAIN: 'Z.AI Max',
  MM: 'MiniMax',
  BACKUP: 'Z.AI Pro',
  // RET-1008-A: the ALIBABA card carries no DB wallet row, so its display
  // form comes from this table alone.
  ALIBABA: 'Qwen Personal Pro',
  OPENAI: 'OpenAI Pro 100',
};

/**
 * The card order (RET-811-A; RET-1008-A adds ALIBABA; Codex Pro 100 leads #1).
 */
export const CARD_WALLET_ORDER = ['OPENAI', 'MAIN', 'ALIBABA', 'MM', 'BACKUP', 'GEMINI'] as const;

/** The plan chip shown on each card. */
const PLAN_CHIP_BY_NAME: Record<string, string> = {
  OPENAI: 'ChatGPT Pro 100 / Codex',
  MAIN: 'GLM Coding Max',
  BACKUP: 'GLM Coding Pro',
  MM: 'MiniMax token plan',
  GEMINI: 'Google AI Pro $20',
  ALIBABA: 'Alibaba Model Studio (Qwen)',
};

/** The governor account the ALIBABA card reads its day terms from (ret934). */
const ALIBABA_RATION_ACCOUNT = 'alibaba';
/** The governor account the OPENAI (Codex) card reads its day terms from. */
const OPENAI_RATION_ACCOUNT = 'openai';

/** Wallet -> governor ration account (the account ids are literal ration keys). */
const RATION_ACCOUNT_BY_WALLET: Record<string, string> = {
  MAIN: 'zai-max',
  BACKUP: 'zai-pro',
  MM: 'minimax',
};

/**
 * The 5-hour aggregation rule, stated in the feed so the app never guesses.
 *
 * A wallet can hold several keys; the provider reports each key's own 5-hour
 * window and the LOWEST headroom (the most consumed key) is what the wallet
 * actually draws on — the same lowest-headroom rule the console's quota board
 * applies. Keys without a fresh reading never contribute.
 */
const FIVE_H_RULE = 'min-across-wallet-keys (lowest 5h headroom wins; unread keys excluded)';

function displayNameOf(name: string): string {
  const plan = PLAN_BY_NAME[name.toUpperCase()];
  return plan ? `${name} (${plan})` : name;
}

/** Stable `source` contract per provider ids of the wallet's member keys. */
function sourceOf(providers: string[]): PublicQuotaWallet['source'] {
  const set = new Set(providers.map((p) => (p ?? '').toLowerCase()));
  const isZai = [...set].some((p) => p.startsWith('zai'));
  const isMinimax = set.has('minimax');
  if (isZai && isMinimax) return 'mixed';
  if (isMinimax) return 'minimax-token-plan';
  if (isZai) return 'zai-coding-plan';
  return 'mixed';
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Null-safe sum: null when both sides null. */
function pickSum(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return a + b;
}

/** Null-safe max: null when both sides null. */
function pickMax(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

function decNum(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

@Injectable()
export class PublicQuotaService {
  private readonly logger = new Logger(PublicQuotaService.name);
  /** Last-known rows: in-memory cache mirrored to disk (survives restarts). */
  private lastKnown = new Map<PublicWalletName, { row: PublicQuotaWallet; at: string }>();
  private openaiDayAnchor: OpenAiDayAnchor | null = null;
  private lastKnownLoaded = false;
  /** Serialise disk writes so concurrent requests cannot interleave. */
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly quota: ZaiQuotaService,
    @InjectRepository(Wallet)
    private readonly walletRepo: Repository<Wallet>,
    @InjectRepository(WalletMember)
    private readonly memberRepo: Repository<WalletMember>,
    @InjectRepository(TenantProvider)
    private readonly providerRepo: Repository<TenantProvider>,
    @InjectRepository(WalletSettings)
    private readonly settingsRepo: Repository<WalletSettings>,
    @Optional()
    private readonly overridesService?: WalletOverridesService,
  ) {}

  /** Build the public feed. Never throws for data reasons — the feed always serves. */
  async feed(): Promise<PublicQuotaFeed> {
    this.ensureLastKnownLoaded();

    // FRESH first — the same discipline as the owner console's quota board:
    // force one provider-own poll cycle, then read the snapshot.
    let staleFeed = false;
    try {
      await this.quota.tick();
    } catch (error) {
      staleFeed = true;
      this.logger.warn(`public-quota: live poll failed, serving last snapshot: ${error}`);
    }
    const snapshot = this.quota.snapshot();
    const nowMs = Date.now();
    const ration = readRationState();
    const rationTickMs = ration.tick_at ? Date.parse(ration.tick_at) : NaN;
    const rationFresh =
      ration.available &&
      Number.isFinite(rationTickMs) &&
      nowMs - rationTickMs <= GOVERNOR_MAX_AGE_MS &&
      nowMs - rationTickMs >= -120_000;
    const freshRationForActive: RationState = rationFresh
      ? ration
      : {
          ...ration,
          available: false,
          unavailable_reason: ration.available ? 'stale_ration_file' : ration.unavailable_reason,
          tick_at: null,
          accounts: {},
          account_by_key: {},
        };
    const governorDoc = readFreshGovernorDoc(nowMs);
    const overridesSnap = this.overridesService
      ? await this.overridesService.getActiveOverridesSnapshot(nowMs)
      : null;

    const listed = await this.listPublicWallets(ration);
    const wallets = {} as Record<PublicQuotaWallet['name'], PublicQuotaWallet>;
    for (const name of PUBLIC_WALLET_NAMES) {
      const entry = listed.find((l) => l.name === name);
      wallets[name] = entry
        ? this.buildRow(name, entry, snapshot, ration, nowMs, staleFeed)
        : this.absentRow(name, listed.length > 0);
    }

    // RET-1008-A: the ONE credits meter, read once per feed for the ALIBABA
    // card (same file the zai-quota mirror serves — never a second meter).
    const alibaba = readAlibabaCreditsReading(nowMs);
    const keyActive = await this.readDirectProviderKeyActive();
    const walletsV2 = this.buildCards(
      wallets,
      ration,
      nowMs,
      alibaba,
      snapshot,
      keyActive,
      governorDoc,
      overridesSnap,
      freshRationForActive,
    );

    // Roll fresh rows + OpenAI day-start anchor into the last-known cache.
    this.updateLastKnown(wallets);

    const fastState = overridesSnap?.factory_priority_fast?.active
      ? overridesSnap.factory_priority_fast
      : governorDoc?.factory_priority_fast?.active
        ? governorDoc.factory_priority_fast
        : { active: false, expiry_mode: 'manual', expires_at: null };

    return {
      wallets,
      // RET-811-A: the wallet cards (OPENAI, MAIN, ALIBABA, MM, BACKUP, GEMINI).
      // Built from the SAME rows the v1 map serves (one source of truth)
      // plus OpenAI wham/usage, the Gemini counter, and the Alibaba credits meter.
      wallets_v2: walletsV2,
      // The governor publishes its tick under several key names; `ration.tick_at`
      // already walks the fallback chain (enforce_tick → updated_at →
      // generated_at → last_status.at) so the feed is never null while a
      // governor file exists.
      tick_at: governorDoc?.ts ?? ration.tick_at,
      generated_at: new Date().toISOString(),
      stale: staleFeed || Object.values(wallets).every((w) => w.stale),
      polled_at: snapshot.polled_at,
      ration_available: Boolean(governorDoc) || ration.available,
      ration_unavailable_reason: governorDoc ? null : ration.unavailable_reason,
      // OPTIONAL: the RET-500 compaction quality gate publishes its standing
      // verdict as a state file. Missing file => `available:false` here; the
      // quota feed still serves 200 with the wallet rows untouched.
      compaction_health: readCompactionHealth(),
      active_overrides: overridesSnap?.active_overrides,
      factory_priority_fast: fastState,
    };
  }

  /**
   * The wallets this surface serves, WITHOUT any owner assertion.
   *
   * The gateway is the owner's single-tenant deployment; to stay deterministic
   * even if stray tenants ever exist, the feed pins to the tenant owning the
   * most canonical wallet names (tie → lexicographically smallest tenant id)
   * and serves only that tenant's rows. No other tenant's rows can leak.
   */
  private async listPublicWallets(ration: RationState): Promise<PublicWalletEntry[]> {
    const canonical = new Set<string>(PUBLIC_WALLET_NAMES);
    const wallets = await this.walletRepo.find();
    const candidates = wallets.filter((w) => canonical.has(canonicalWalletName(w.name) ?? ''));
    if (candidates.length === 0) return [];

    const byTenant = new Map<string, typeof candidates>();
    for (const wallet of candidates) {
      const list = byTenant.get(wallet.tenant_id) ?? [];
      list.push(wallet);
      byTenant.set(wallet.tenant_id, list);
    }
    const pinned = [...byTenant.entries()].sort(
      (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
    )[0];
    const tenantId = pinned[0];

    const members = await this.memberRepo.find({ where: { tenant_id: tenantId } });
    const keys = await this.providerRepo.find({
      where: { tenant_id: tenantId },
      select: ['id', 'label', 'provider'],
    });
    const keyById = new Map(keys.map((k) => [k.id, k]));

    const out: PublicWalletEntry[] = [];
    for (const wallet of pinned[1]) {
      const name = canonicalWalletName(wallet.name);
      if (!name) continue;
      const row = await this.settingsRepo.findOne({ where: { wallet_id: wallet.id } });
      const memberKeys = members
        .filter((m) => m.wallet_id === wallet.id)
        .map((m) => ({
          label: keyById.get(m.tenant_provider_id)?.label ?? '',
          provider: keyById.get(m.tenant_provider_id)?.provider ?? '',
        }))
        .filter((k) => k.label !== '');
      const accountNames = [
        ...new Set(
          memberKeys.map((k) => ration.account_by_key[k.label]).filter((a): a is string => !!a),
        ),
      ];
      out.push({
        name,
        walletId: wallet.id,
        color: wallet.color ?? null,
        parked: row?.parked ?? false,
        priority: row?.priority ?? 0,
        memberKeys,
        accountNames,
      });
    }
    return out.sort(
      (a, b) =>
        PUBLIC_WALLET_NAMES.indexOf(a.name) - PUBLIC_WALLET_NAMES.indexOf(b.name) ||
        a.priority - b.priority,
    );
  }

  /**
   * RET-811-A — the wallet cards (RET-1008-A adds ALIBABA and the day trio).
   *
   * MAIN / BACKUP / MM are derived from the SAME v1 rows the feed already
   * serves (one source of truth, never a second line calculation). GEMINI
   * has no provider-exposed quota percentage, so its limit fields are null
   * and OUR request counter is served instead (`limit_exposed: false`).
   * ALIBABA is built from the ONE credits meter + the governor's own
   * `alibaba` account (see `alibabaCard`).
   */
  /**
   * Read live `tenant_providers.is_active` for direct-card wallets (ALIBABA,
   * OPENAI) so `/quota.json` & `/wallets/progress` never disagree with
   * `/wallets/settings` when the governor parks a provider key.
   * Returns `null` when no matching key rows exist (or have no boolean flag).
   */
  private async readDirectProviderKeyActive(): Promise<{
    alibaba: boolean | null;
    openai: boolean | null;
  }> {
    try {
      const rows = await this.providerRepo.find({
        select: ['id', 'label', 'provider', 'is_active'],
      });
      const check = (needles: string[]): boolean | null => {
        const matched = rows.filter((r) => {
          const hay = `${r.label ?? ''} ${r.provider ?? ''}`.toLowerCase();
          return needles.some((n) => hay.includes(n));
        });
        const withFlag = matched.filter((r) => typeof r.is_active === 'boolean');
        if (withFlag.length === 0) return null;
        return withFlag.some((r) => r.is_active === true);
      };
      return {
        alibaba: check(['alibaba', 'qwen', 'dashscope']),
        openai: check(['openai', 'codex']),
      };
    } catch {
      return { alibaba: null, openai: null };
    }
  }

  private buildCards(
    wallets: Record<PublicWalletName, PublicQuotaWallet>,
    ration: RationState,
    nowMs: number,
    alibaba: AlibabaCreditsReading,
    snapshot: ZaiQuotaSnapshot,
    keyActive: { alibaba: boolean | null; openai: boolean | null } = {
      alibaba: null,
      openai: null,
    },
    governorDoc: FreshGovernorDoc | null = null,
    overridesSnap: ActiveOverridesSnapshot | null = null,
    freshRationForActive: RationState = ration,
  ): PublicQuotaWalletV2[] {
    const cards: PublicQuotaWalletV2[] = [];
    for (const name of CARD_WALLET_ORDER) {
      if (name === 'OPENAI') {
        cards.push(
          this.openaiCard(
            snapshot,
            freshRationForActive,
            nowMs,
            keyActive.openai,
            governorDoc,
            overridesSnap,
          ),
        );
        continue;
      }
      if (name === 'GEMINI') {
        cards.push(this.geminiCard(nowMs, freshRationForActive));
        continue;
      }
      if (name === 'ALIBABA') {
        cards.push(
          this.alibabaCard(
            freshRationForActive,
            alibaba,
            nowMs,
            keyActive.alibaba,
            governorDoc,
            overridesSnap,
          ),
        );
        continue;
      }
      const row = wallets[name];
      if (!row) continue;
      // RET-811-F1 (D1): the LIVE governor publishes TODAY's reserve as
      // `reserve_unlocked_pct` and the chained rollover as `rollover_seed_pct`.
      // The v1 formula strip reads `reserve_pct` / `rollover_pool_pct`, which
      // are null/0 on the live shape, so the v2 card falls back to the
      // wallet's OWN governor account (the same lookup dayResetAt uses).
      // The numbers are the governor's own published fields — never invented.
      const gov = this.governorDayTerms(ration, name);
      const reserveTerm =
        gov.reserve !== null && gov.reserve > 0
          ? gov.reserve
          : row.formula.reserve_pct !== null && row.formula.reserve_pct > 0
            ? row.formula.reserve_pct
            : gov.reserve;
      const rolloverTerm =
        gov.rollover !== null && gov.rollover > 0
          ? gov.rollover
          : row.formula.rollover_pool_pct !== null && row.formula.rollover_pool_pct > 0
            ? row.formula.rollover_pool_pct
            : gov.rollover;
      // RET-1008-A day trio (readings only): allocation is the governor's
      // published line, used is the governor's published spend, left is the
      // ONE subtraction between them. When the row is last-known (stale)
      // the trio is NULL — never present an old number as live, never a 0.
      const readingLost = row.stale;
      const leftOverall = readingLost ? null : row.weekly_pct_left;
      const todayAllocation = readingLost ? null : row.allowed_today_pct;
      const todayUsed = readingLost ? null : row.used_today_pct;
      const todayLeft =
        todayAllocation === null || todayUsed === null
          ? null
          : round(todayAllocation - todayUsed, 6);
      const leftTodayPct =
        todayAllocation !== null && todayAllocation > 0 && todayLeft !== null
          ? round((todayLeft / todayAllocation) * 100, 2)
          : null;
      const stateCode: PublicQuotaWalletV2['state_code'] = row.halted
        ? 'halted'
        : row.parked
          ? 'parked'
          : 'running';
      cards.push({
        name,
        plan_name: PLAN_CHIP_BY_NAME[name] ?? name,
        source: row.source,
        used_today_pct: row.used_today_pct,
        allowed_today_pct: row.allowed_today_pct,
        base_pct: row.formula.base_pct,
        reserve_today_pct: reserveTerm,
        rollover_pct: rolloverTerm,
        day_resets_at: this.dayResetAt(ration, name),
        five_h_used_pct: row.five_h_pct_left === null ? null : round(100 - row.five_h_pct_left, 2),
        five_h_resets_at: row.five_h_reset_at,
        five_h_rule: FIVE_H_RULE,
        weekly_used_pct: row.weekly_pct_left === null ? null : round(100 - row.weekly_pct_left, 2),
        weekly_pct_left: row.weekly_pct_left,
        weekly_resets_at: row.weekly_reset_at ?? row.week_reset_at,
        pace: row.pace,
        parked: row.parked,
        stale: row.stale,
        polled_at: row.polled_at,
        limit_exposed: true,
        counter: null,
        note: row.note,
        // RET-1008-A additive fields.
        display_name: displayNameOf(name),
        color: row.color,
        published:
          !RETIRED_PUBLIC_WALLETS.has(name) &&
          !(name === 'MM' && (row.stale || row.parked || row.halted)) &&
          row.published,
        left_overall_pct: leftOverall,
        left_overall: leftOverall,
        today_allocation: todayAllocation,
        today_used: todayUsed,
        today_left: todayLeft,
        left_today: todayLeft,
        left_today_pct: leftTodayPct,
        allocation_unit: 'percent',
        reserve_locked: gov.locked,
        reserve_unlockable: reserveTerm,
        state: readingLost ? 'reading lost' : stateCode,
        state_code: stateCode,
        unlocks_at: this.dayResetAt(ration, name),
        last_reading_at: row.polled_at,
        error: readingLost ? 'stale_reading' : null,
      });
    }
    return cards;
  }

  /**
   * The wallet's OWN governor day terms (RET-811-F1 / D1, RET-811-F2).
   *
   * On the CHAINED governor shape the day's reserve is published as
   * `reserve_unlocked_pct` and the chained rollover as `rollover_seed_pct`
   * (there is no `reserve_pct` / `rollover_pool_pct` to read). The POD copies
   * of the ration file — what this process actually reads, since
   * MANIFEST_RET670_RATION_FILE points at the recordings volume — publish
   * the RET-670-V4.2 "room" shape instead: no chained fields at all, but
   * `own_day_flip_at`, the `v42_spendable_today_pct` / `v42_room_pct` pair,
   * and a top-level `rollover_pool_pct`. There the governor's own
   * release_stage text states the model (room = day-start left - owner
   * floor; the explicit unlocked reserve is ADDITIVE), so the unlocked
   * reserve is the ONE subtraction the governor itself defines:
   * spendable - room. 0.0 is a REAL value on both shapes (the reserve is
   * fully room today) — kept, never turned into null. These are the
   * governor's OWN numbers for THIS wallet's account — never invented here.
   */
  private governorDayTerms(
    ration: RationState,
    name: PublicWalletName,
  ): { reserve: number | null; rollover: number | null; locked: number | null } {
    const account = RATION_ACCOUNT_BY_WALLET[name];
    if (!account) return { reserve: null, rollover: null, locked: null };
    const decision = ration.accounts[account]?.decision ?? null;
    if (!decision) return { reserve: null, rollover: null, locked: null };
    // RET-1119-B (D-2026-12-09-03): prefer explicit `reserve_unlocked_pct`
    // wherever published (top-level or nested `v42_provider_truth` /
    // `v41_provider_truth`) so a real `0.0` never falls through to
    // `spendable - room` and mislabels burn-marathon / dry-all window headroom
    // as unlocked reserve.
    const explicitReserve =
      decNum(decision.reserve_unlocked_pct) ??
      decNum(decision.v42_provider_truth?.reserve_unlocked_pct) ??
      decNum(decision.v41_provider_truth?.reserve_unlocked_pct);
    return {
      reserve: explicitReserve ?? this.podUnlockedReserve(decision),
      // The chained seed wins when published; the pod shape's top-level pool
      // (0.0 included) is the fallback.
      rollover: decNum(decision.rollover_seed_pct) ?? decNum(decision.rollover_pool_pct),
      // RET-1008-A: the cumulative locked reserve, verbatim (display only).
      locked: decNum(decision.reserve_locked_total_pct),
    };
  }

  /**
   * The pod model's unlocked reserve: spendable - room (RET-811-F2).
   *
   * The ONE subtraction the governor's own release_stage text states for the
   * RET-670-V4.2 "room" shape (spendable = room + explicit unlocked
   * reserve). Skipped when the decision is in burn-marathon / drain override
   * mode (RET-1119-B), where spendable > room reflects lifted window headroom
   * rather than unlocked reserve. The v42 pair is read first; the v41 pair is
   * the older nested fallback. Rounded to 6-dp publication precision.
   */
  private podUnlockedReserve(decision: RationDecision): number | null {
    if (this.isMarathonOrOverrideSpendable(decision)) return 0;
    const usable42 = decNum(decision.v42_spendable_today_pct);
    const room42 = decNum(decision.v42_room_pct);
    if (usable42 !== null && room42 !== null) return round(Math.max(0, usable42 - room42), 6);
    const usable41 = decNum(decision.v41_spendable_today_pct);
    const room41 = decNum(decision.v41_provider_truth?.room_pct);
    if (usable41 !== null && room41 !== null) return round(Math.max(0, usable41 - room41), 6);
    return null;
  }

  /**
   * Detects burn-marathon / drain-override shapes where `v42_spendable_today_pct`
   * is lifted to provider window headroom rather than `room + unlocked_reserve`
   * (RET-1119-B, D-2026-12-09-03).
   */
  private isMarathonOrOverrideSpendable(decision: RationDecision): boolean {
    if (decision.marathon === true || decision.burn_marathon === true) return true;
    const model = (decision.ration_model ?? '').toLowerCase();
    const stage = (decision.release_stage ?? '').toLowerCase();
    if (model.includes('marathon') || stage.includes('marathon')) return true;
    if (
      Array.isArray(decision.reasons) &&
      decision.reasons.some((r) => typeof r === 'string' && r.toLowerCase().includes('marathon'))
    ) {
      return true;
    }
    return false;
  }

  /**
   * The wallet's OWN day anchor (the ration day unlock instant).
   *
   * Each wallet runs on its own clock (MAIN 23:13Z, BACKUP 22:44Z, MM
   * 12:00:17Z), so the reset time is read from the wallet's own ration
   * account decision — never from the feed-level day clock.
   */
  private dayResetAt(ration: RationState, name: PublicWalletName): string | null {
    const account = RATION_ACCOUNT_BY_WALLET[name];
    if (!account) return null;
    const decision = ration.accounts[account]?.decision ?? null;
    if (!decision) return null;
    if (typeof decision.day_unlocks_at_iso === 'string') return decision.day_unlocks_at_iso;
    const epoch = decNum(decision.day_unlocks_at_iso);
    if (epoch !== null) return new Date(epoch * 1000).toISOString();
    // RET-811-F2: the POD copies publish the wallet's own next-day flip
    // instant instead of the chained unlock instant. Both are ISO strings;
    // null only when the decision carries neither.
    if (typeof decision.own_day_flip_at === 'string') return decision.own_day_flip_at;
    return null;
  }

  /** The Gemini card: OUR counter, never an invented percentage. */
  /**
   * Codex / OpenAI Pro 100 card (reads live `openai-wham-usage` from ZaiQuotaService
   * + governor/pacer daily allowance & reserve thresholds).
   */
  private openaiCard(
    snapshot: ZaiQuotaSnapshot,
    ration: RationState,
    nowMs: number,
    keyActive: boolean | null = null,
    governorDoc: FreshGovernorDoc | null = null,
    overridesSnap: ActiveOverridesSnapshot | null = null,
  ): PublicQuotaWalletV2 {
    const entries = Object.values(snapshot.labels ?? {});
    const openaiEntry =
      snapshot.labels?.['OpenAI'] ??
      entries.find(
        (l) => l?.source === OPENAI_QUOTA_SOURCE || l?.label?.toLowerCase() === 'openai',
      ) ??
      null;
    const decision = ration.accounts[OPENAI_RATION_ACCOUNT]?.decision ?? null;
    const govOai = governorDoc?.wallets?.openai ?? null;
    const govDaily = govOai?.daily ?? null;
    const oaiOv = overridesSnap?.active_overrides?.openai ?? null;
    const unleashActive = Boolean(governorDoc?.overrides?.openai_weekly_unleash?.active);

    const polledMs = openaiEntry?.polled_at ? Date.parse(openaiEntry.polled_at) : NaN;
    const hasReading =
      openaiEntry !== null &&
      (openaiEntry.weekly_pct_left !== null || openaiEntry.five_h_pct_left !== null);
    const stale =
      !hasReading ||
      Boolean(openaiEntry?.error) ||
      (Number.isFinite(polledMs) && nowMs - polledMs > QUOTA_STALE_AFTER_MS);

    const weeklyLeft = !stale && openaiEntry ? openaiEntry.weekly_pct_left : null;
    const weeklyUsed = weeklyLeft === null ? null : round(100 - weeklyLeft, 2);
    const fiveHLeft = !stale && openaiEntry ? openaiEntry.five_h_pct_left : null;
    const fiveHUsed = fiveHLeft === null ? null : round(100 - fiveHLeft, 2);

    // Daily Pro 100 chained owner-v4.2 math (7-day weekly pool = 14.2857%/day =
    // 10.0% base + 4.29% reserve; unused base & reserve chain forward day-over-day;
    // Day 7 is drain day with 0% locked reserve).
    const WEEKLY_DAYS = 7;
    const DAILY_SLICE_PCT = 100 / WEEKLY_DAYS; // 14.285714...%
    const envBase = Number(process.env.OPENAI_DAILY_BASE_PCT ?? '10.0');
    const dailyBasePct =
      Number.isFinite(envBase) && envBase > 0 && envBase <= DAILY_SLICE_PCT ? envBase : 10.0;
    const resetMs = openaiEntry?.weekly_reset_at ? Date.parse(openaiEntry.weekly_reset_at) : NaN;
    const futureDays =
      Number.isFinite(resetMs) && resetMs > nowMs
        ? Math.min(WEEKLY_DAYS - 1, Math.max(0, Math.floor((resetMs - nowMs) / 86_400_000)))
        : 6;
    const dayNumber = WEEKLY_DAYS - futureDays; // 1..7
    const dailyReservePct =
      futureDays === 0 ? 0 : round(Math.max(0, DAILY_SLICE_PCT - dailyBasePct), 2); // 4.29% on days 1..6, 0% on day 7

    const govAllowed =
      decNum(govDaily?.today_allocation_pct) ??
      (decision ? decNum(decision.v42_spendable_today_pct) : null);
    const govUsed =
      decNum(govDaily?.today_used_pct) ?? (decision ? decNum(decision.spent_today_pct) : null);
    const govRemaining =
      decNum(govDaily?.today_left_pct) ?? (decision ? decNum(decision.remaining_today_pct) : null);
    const govLeftTodayPct =
      decNum(govDaily?.left_today_share_pct) ??
      (decision ? decNum(decision.v42_left_today_pct) : null);
    const govBasePct = decNum(govDaily?.base_pct) ?? (decision ? decNum(decision.base_pct) : null);
    const govRolloverPct =
      decNum(govDaily?.rollover_pct) ?? (decision ? decNum(decision.rollover_pool_pct) : null);
    const govReserveUnlocked =
      decNum(govDaily?.reserve_unlocked_pct) ??
      (decision ? decNum(decision.reserve_unlocked_pct) : null);
    const govReserveLocked =
      decNum(govDaily?.reserve_locked_pct) ??
      (decision ? decNum(decision.reserve_locked_total_pct) : null);
    const mirrorGovernor = govAllowed !== null;

    // Reserve stays LOCKED by default unless explicitly unlocked for today via
    // live DB override (0ms), governor decision, OPENAI_RESERVE_UNLOCKED_UNTIL (> nowMs),
    // OPENAI_RESERVE_UNLOCKED=1, or an explicit ADM_OPENAI_PCT_HARD_STOP env override.
    const unlockUntilRaw = process.env.OPENAI_RESERVE_UNLOCKED_UNTIL;
    const unlockUntilMs = unlockUntilRaw ? Date.parse(unlockUntilRaw) : NaN;
    const envHardStopRaw =
      process.env.ADM_OPENAI_PCT_HARD_STOP ?? process.env.OPENAI_DAILY_HARD_STOP_PCT;
    const envHardStop = envHardStopRaw ? Number(envHardStopRaw) : NaN;
    const uiReserveReleased = Boolean(oaiOv?.release_reserve);
    const uiExemptDaily = Boolean(oaiOv?.exempt_daily_quota) || unleashActive;
    const reserveUnlocked =
      uiReserveReleased ||
      uiExemptDaily ||
      (govReserveUnlocked !== null && govReserveUnlocked > 0) ||
      (Number.isFinite(unlockUntilMs) && nowMs < unlockUntilMs) ||
      process.env.OPENAI_RESERVE_UNLOCKED === '1' ||
      (Number.isFinite(envHardStop) && envHardStop > dailyBasePct + 0.5);

    const floorWithReserve = futureDays * DAILY_SLICE_PCT;
    const availReserve =
      !stale && weeklyLeft !== null
        ? round(Math.min(dailyReservePct, Math.max(0, weeklyLeft - floorWithReserve)), 2)
        : null;
    let reserveUnlockable = stale
      ? null
      : uiReserveReleased
        ? (availReserve ?? govReserveUnlocked ?? dailyReservePct)
        : mirrorGovernor
          ? (govReserveUnlocked ?? 0)
          : (govReserveUnlocked ?? (reserveUnlocked ? (availReserve ?? 0) : 0));
    let reserveLocked = stale
      ? null
      : uiReserveReleased || uiExemptDaily
        ? 0
        : mirrorGovernor
          ? (govReserveLocked ?? 0)
          : (govReserveLocked ?? (reserveUnlocked ? 0 : (availReserve ?? 0)));
    const effectiveFloor = floorWithReserve + (reserveLocked ?? 0);

    // Track day-start weekly_pct_left across Day 1..7 so Day 2+ rollover is exact
    // instead of mistakenly comparing cumulative weekly spend to a single-day cap.
    let dayStartLeftPct: number | null = null;
    if (!stale && weeklyLeft !== null) {
      const resetKey = openaiEntry?.weekly_reset_at ?? 'unknown';
      if (dayNumber === 1) {
        dayStartLeftPct = 100.0;
        this.openaiDayAnchor = { reset_at: resetKey, day_number: 1, day_start_left_pct: 100.0 };
      } else if (
        this.openaiDayAnchor &&
        this.openaiDayAnchor.reset_at === resetKey &&
        this.openaiDayAnchor.day_number === dayNumber
      ) {
        dayStartLeftPct = Math.max(weeklyLeft, this.openaiDayAnchor.day_start_left_pct);
      } else {
        // First observation on Day 2..7 after restart: anchor at current weeklyLeft
        // (today_left = weeklyLeft - effectiveFloor is STILL exact regardless!).
        dayStartLeftPct = weeklyLeft;
        this.openaiDayAnchor = {
          reset_at: resetKey,
          day_number: dayNumber,
          day_start_left_pct: weeklyLeft,
        };
      }
    }

    const derivedTodayLeft =
      !stale && weeklyLeft !== null ? round(Math.max(0, weeklyLeft - effectiveFloor), 2) : null;
    const derivedTodayAllocation =
      !stale && dayStartLeftPct !== null && derivedTodayLeft !== null
        ? round(Math.max(derivedTodayLeft, Math.max(0, dayStartLeftPct - effectiveFloor)), 2)
        : null;
    const derivedTodayUsed =
      derivedTodayAllocation !== null && derivedTodayLeft !== null
        ? round(Math.max(0, derivedTodayAllocation - derivedTodayLeft), 2)
        : null;

    const effectiveBasePct = mirrorGovernor ? (govBasePct ?? dailyBasePct) : dailyBasePct;
    let todayAllocation = stale ? null : (govAllowed ?? derivedTodayAllocation);
    const todayUsed = stale ? null : (govUsed ?? derivedTodayUsed);
    let todayLeft = stale
      ? null
      : mirrorGovernor && govRemaining !== null
        ? govRemaining
        : todayAllocation !== null && todayUsed !== null
          ? round(Math.max(0, todayAllocation - todayUsed), 2)
          : null;
    // Apply live UI overrides in 0ms even before the 2m governor tick runs
    if (
      !stale &&
      uiReserveReleased &&
      mirrorGovernor &&
      (govReserveLocked ?? 0) > 0 &&
      todayAllocation !== null
    ) {
      const add = govReserveLocked ?? 0;
      todayAllocation = round(todayAllocation + add, 2);
      todayLeft = todayLeft !== null ? round(todayLeft + add, 2) : null;
      reserveUnlockable = round((govReserveUnlocked ?? 0) + add, 2);
      reserveLocked = 0;
    }
    if (!stale && uiExemptDaily && weeklyLeft !== null) {
      const floor = unleashActive ? 0.0 : 4.5;
      const spendablePool = round(Math.max(0, weeklyLeft - floor), 2);
      const usedNow = todayUsed ?? 0;
      todayAllocation = round(Math.max(todayAllocation ?? 0, spendablePool + usedNow), 2);
      todayLeft = round(Math.max(todayLeft ?? 0, spendablePool), 2);
      reserveLocked = 0;
    }
    const leftTodayPct = stale
      ? null
      : todayAllocation !== null && todayAllocation > 0 && todayLeft !== null
        ? round(Math.min(100, Math.max(0, (todayLeft / todayAllocation) * 100)), 2)
        : todayAllocation === 0
          ? 0
          : govLeftTodayPct;
    const rolloverPct =
      mirrorGovernor && govRolloverPct !== null
        ? govRolloverPct
        : todayAllocation !== null
          ? round(Math.max(0, todayAllocation - effectiveBasePct - (reserveUnlockable ?? 0)), 2)
          : 0;

    const keyParked = keyActive === false;
    const halt =
      !uiExemptDaily &&
      (govOai?.halt === true ||
        govOai?.allow === false ||
        decision?.halt === true ||
        decision?.allow === false ||
        (todayLeft !== null && todayLeft <= 0));
    const stateCode: PublicQuotaWalletV2['state_code'] = stale
      ? keyParked
        ? 'parked'
        : halt
          ? 'halted'
          : 'error'
      : keyParked
        ? 'parked'
        : halt
          ? 'halted'
          : 'running';

    const fallbackDayReset = nextAnchorClockIso(nowMs, openaiEntry?.weekly_reset_at ?? null, 10, 5);
    const dayResetsAt = ensureFutureIso(
      govDaily?.day_resets_at ??
        (typeof decision?.own_day_flip_at === 'string' ? decision.own_day_flip_at : null),
      nowMs,
      fallbackDayReset,
    );

    const fastRaw =
      overridesSnap?.factory_priority_fast ?? governorDoc?.factory_priority_fast ?? null;
    const fastExpMs =
      fastRaw?.expires_at && typeof fastRaw.expires_at === 'string'
        ? Date.parse(fastRaw.expires_at)
        : NaN;
    const fastActive =
      Boolean(fastRaw?.active) &&
      (!fastRaw?.expires_at || (Number.isFinite(fastExpMs) && fastExpMs > nowMs));
    let priorityFastLabel: string | null = null;
    if (fastActive) {
      if (Number.isFinite(fastExpMs)) {
        const sdqClock = new Intl.DateTimeFormat('en-US', {
          timeZone: 'America/Santo_Domingo',
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
        }).format(new Date(fastExpMs));
        priorityFastLabel = `⚡ Priority Fast Mode ON · until ${sdqClock}`;
      } else {
        priorityFastLabel = '⚡ Priority Fast Mode ON';
      }
    }

    const openaiTotalDays =
      typeof govDaily?.total_days === 'number' && govDaily.total_days > 0
        ? govDaily.total_days
        : WEEKLY_DAYS;
    const openaiDerivedRemDays =
      Number.isFinite(resetMs) && resetMs > nowMs
        ? futureDays
        : typeof govDaily?.day_number === 'number'
          ? Math.max(0, openaiTotalDays - govDaily.day_number)
          : futureDays;
    const openaiRemainingDays =
      typeof govDaily?.remaining_days === 'number' && Number.isFinite(govDaily.remaining_days)
        ? govDaily.remaining_days
        : openaiDerivedRemDays;
    const openaiPace = computeWalletPaceGear({
      actualLeftPct: weeklyLeft,
      remainingDays: openaiRemainingDays,
      totalDays: openaiTotalDays,
      exemptDailyQuota: !stale && uiExemptDaily,
    });

    return {
      name: 'OPENAI',
      plan_name: priorityFastLabel ?? PLAN_CHIP_BY_NAME.OPENAI,
      priority_fast_label: priorityFastLabel,
      expected_left_pct: openaiPace.expected_left_pct,
      margin_pct: openaiPace.margin_pct,
      pace_gear: openaiPace.pace_gear,
      source: OPENAI_QUOTA_SOURCE,
      used_today_pct: todayUsed,
      allowed_today_pct: todayAllocation,
      base_pct: stale ? null : effectiveBasePct,
      reserve_today_pct: reserveUnlockable,
      rollover_pct: stale ? null : rolloverPct,
      day_resets_at: dayResetsAt,
      five_h_used_pct: null,
      five_h_resets_at: null,
      five_h_rule: 'none (OpenAI Pro 100 has no 5-hour window — 5h pace disabled)',
      weekly_used_pct: weeklyUsed,
      weekly_pct_left: weeklyLeft,
      weekly_resets_at: openaiEntry?.weekly_reset_at ?? null,
      pace: null,
      parked: keyParked,
      stale,
      polled_at: openaiEntry?.polled_at ?? null,
      limit_exposed: true,
      counter: null,
      note: stale ? 'OpenAI Codex quota reading unavailable' : null,
      display_name: 'CODEX (OpenAI Pro 100)',
      color: 'teal',
      published: hasReading,
      left_overall_pct: weeklyLeft,
      left_overall: weeklyLeft,
      today_allocation: todayAllocation,
      today_used: todayUsed,
      today_left: todayLeft,
      left_today: todayLeft,
      left_today_pct: leftTodayPct,
      allocation_unit: 'percent',
      reserve_locked: reserveLocked,
      reserve_unlockable: reserveUnlockable,
      state: stale ? 'reading lost' : stateCode,
      state_code: stateCode,
      unlocks_at: dayResetsAt,
      last_reading_at: openaiEntry?.polled_at ?? null,
      error: stale ? (openaiEntry?.error ?? 'stale_reading') : null,
    };
  }

  private geminiCard(nowMs: number, ration?: RationState): PublicQuotaWalletV2 {
    const counter = readGeminiCounter(nowMs);
    const isAntigravity = Boolean(counter.available && counter.note?.includes('Antigravity'));

    if (isAntigravity) {
      const weeklyTarget = Math.max(
        100,
        Number(process.env.GEMINI_WEEKLY_TARGET_TURNS ?? '7000') || 7000,
      );
      const dailyTarget = Math.max(
        50,
        Number(process.env.GEMINI_DAILY_TARGET_TURNS ?? '1000') || 1000,
      );
      const weeklyUsedPct = round(Math.min(100, (counter.week / weeklyTarget) * 100), 2);
      const weeklyLeftPct = round(Math.max(0, 100 - weeklyUsedPct), 2);

      // Real Google AI / Antigravity weekly refresh anchor:
      // Owner verified 2d 8h left at 2026-12-14T19:18Z -> 2026-12-17T03:18:00Z
      // (Wed Dec 16 · 11:18 PM AST), repeating every 7 days.
      const WEEK_MS = 7 * 86_400_000;
      const anchorRaw = process.env.GEMINI_WEEKLY_RESET_ANCHOR_ISO ?? '2026-12-17T03:18:00.000Z';
      const anchorMs = Date.parse(anchorRaw);
      let weeklyResetMs = Number.isFinite(anchorMs)
        ? anchorMs
        : Date.parse('2026-12-17T03:18:00.000Z');
      while (weeklyResetMs <= nowMs) weeklyResetMs += WEEK_MS;
      while (weeklyResetMs - WEEK_MS > nowMs) weeklyResetMs -= WEEK_MS;
      const weeklyResetsAt = new Date(weeklyResetMs).toISOString();
      const dayResetsAt = nextAnchorClockIso(nowMs, weeklyResetsAt, 3, 18);

      // Identical weekly chained-rollover math to OpenAI:
      //   10.0% daily base + 4.29% (100/7 - 10) same-day reserve = 14.2857%/day.
      //   Reserve is locked ONLY for the same day; unused base AND unused past reserves
      //   automatically roll over into next day's allowance (floorWithReserve protects futureDays only).
      const WEEKLY_DAYS = 7;
      const DAILY_SLICE_PCT = 100 / WEEKLY_DAYS;
      const basePct = 10.0;
      const futureDays =
        weeklyResetMs > nowMs
          ? Math.min(WEEKLY_DAYS - 1, Math.max(0, Math.floor((weeklyResetMs - nowMs) / 86_400_000)))
          : 0;
      const dailyReserveExact = futureDays === 0 ? 0 : Math.max(0, DAILY_SLICE_PCT - basePct);
      const todayUsedPct = round((counter.today / weeklyTarget) * 100, 2);
      const floorWithReserve = futureDays * DAILY_SLICE_PCT;
      const availReserveExact = Math.min(
        dailyReserveExact,
        Math.max(0, weeklyLeftPct - floorWithReserve),
      );
      const availReservePct = round(availReserveExact, 2);

      const govDecision = ration?.accounts?.['gemini']?.decision ?? null;
      const govReserveUnlocked = govDecision ? decNum(govDecision.reserve_unlocked_pct) : null;
      const isReserveUnlocked =
        (govReserveUnlocked !== null && govReserveUnlocked > 0) ||
        process.env.GEMINI_RESERVE_UNLOCKED === '1';
      const reserveUnlockable = isReserveUnlocked ? availReservePct : 0;
      const reserveLocked = isReserveUnlocked ? 0 : availReservePct;
      const effectiveFloor = floorWithReserve + (isReserveUnlocked ? 0 : availReserveExact);

      const dayStartLeftPct = Math.min(100, weeklyLeftPct + todayUsedPct);
      const todayLeftPctPts = round(Math.max(0, weeklyLeftPct - effectiveFloor), 2);
      const todayAllocation = round(
        Math.max(todayLeftPctPts, Math.max(0, dayStartLeftPct - effectiveFloor)),
        2,
      );
      const rolloverPct = round(Math.max(0, todayAllocation - basePct - reserveUnlockable), 2);
      const leftTodayPct =
        todayAllocation > 0
          ? round(Math.min(100, Math.max(0, (todayLeftPctPts / todayAllocation) * 100)), 2)
          : 0;

      const geminiPace = computeWalletPaceGear({
        actualLeftPct: weeklyLeftPct,
        remainingDays: futureDays,
        totalDays: WEEKLY_DAYS,
        exemptDailyQuota: false,
      });

      return {
        name: 'GEMINI',
        plan_name: 'Google AI / Antigravity',
        expected_left_pct: geminiPace.expected_left_pct,
        margin_pct: geminiPace.margin_pct,
        pace_gear: geminiPace.pace_gear,
        source: 'google-ai-pro',
        used_today_pct: todayUsedPct,
        allowed_today_pct: todayAllocation,
        base_pct: basePct,
        reserve_today_pct: reserveUnlockable,
        rollover_pct: rolloverPct,
        day_resets_at: dayResetsAt,
        five_h_used_pct: round(
          Math.min(100, (counter.five_h / Math.max(1, dailyTarget * 0.6)) * 100),
          2,
        ),
        five_h_resets_at: null,
        five_h_rule: 'estimated from live Antigravity turns (Google exposes no % quota API)',
        weekly_used_pct: weeklyUsedPct,
        weekly_pct_left: weeklyLeftPct,
        weekly_resets_at: weeklyResetsAt,
        pace: null,
        parked: false,
        stale: false,
        polled_at: counter.last_run_at,
        limit_exposed: true,
        counter: { today: counter.today, five_h: counter.five_h, week: counter.week },
        note: `Est. from local Antigravity turns (${counter.today}/${dailyTarget} today · ${counter.week}/${weeklyTarget} rolling 7d)`,
        display_name: 'GEMINI / Antigravity',
        color: 'indigo',
        published: true,
        left_overall_pct: weeklyLeftPct,
        left_overall: weeklyLeftPct,
        today_allocation: todayAllocation,
        today_used: todayUsedPct,
        today_left: todayLeftPctPts,
        left_today: todayLeftPctPts,
        left_today_pct: leftTodayPct,
        allocation_unit: 'percent',
        reserve_locked: reserveLocked,
        reserve_unlockable: reserveUnlockable,
        state: 'running',
        state_code: 'running',
        unlocks_at: dayResetsAt,
        last_reading_at: counter.last_run_at,
        error: null,
      };
    }

    return {
      name: 'GEMINI',
      plan_name: PLAN_CHIP_BY_NAME.GEMINI,
      source: 'google-ai-pro',
      used_today_pct: null,
      allowed_today_pct: null,
      base_pct: null,
      reserve_today_pct: null,
      rollover_pct: null,
      day_resets_at: null,
      five_h_used_pct: null,
      five_h_resets_at: null,
      five_h_rule: 'counter-only (no provider quota window exposed)',
      weekly_used_pct: null,
      weekly_pct_left: null,
      weekly_resets_at: null,
      pace: null,
      parked: false,
      stale: !counter.available,
      polled_at: counter.last_run_at,
      limit_exposed: false,
      counter: counter.available
        ? { today: counter.today, five_h: counter.five_h, week: counter.week }
        : null,
      note: counter.available
        ? [
            'Google AI Pro exposes no quota percentage here — showing our own request counter',
            counter.note,
          ]
            .filter(Boolean)
            .join(' · ')
        : counter.note,
      // RET-1008-A additive fields. GEMINI exposes no pool percentage, so
      // the day trio stays null — the counter is the only honest reading.
      display_name: displayNameOf('GEMINI'),
      color: null,
      published: counter.available,
      left_overall_pct: null,
      left_overall: null,
      today_allocation: null,
      today_used: null,
      today_left: null,
      left_today: null,
      left_today_pct: null,
      allocation_unit: 'percent',
      reserve_locked: null,
      reserve_unlockable: null,
      state: counter.available ? 'no_data' : 'reading lost',
      state_code: 'no_data',
      unlocks_at: null,
      last_reading_at: counter.last_run_at,
      error: null,
    };
  }

  /**
   * RET-1008-A — the ALIBABA card, between MAIN and MM.
   *
   * Readings come from the ONE credits meter file (the same file the
   * zai-quota mirror serves, parsed with the mirror's own parser) and the
   * governor's own `alibaba` account. A stale or missing meter is a READING
   * LOSS: the card serves NULL numbers with `state: 'reading lost'` — never
   * the stale figures, never a zero, never a second meter. The plan-day cap
   * is the governor's own published ret934 field; until the governor
   * publishes it the day figures stay null (slice B owns that rule).
   */
  private alibabaCard(
    ration: RationState,
    reading: AlibabaCreditsReading,
    nowMs: number = Date.now(),
    keyActive: boolean | null = null,
    governorDoc: FreshGovernorDoc | null = null,
    overridesSnap: ActiveOverridesSnapshot | null = null,
  ): PublicQuotaWalletV2 {
    const state = reading.state;
    const decision = ration.accounts[ALIBABA_RATION_ACCOUNT]?.decision ?? null;
    const govAli = governorDoc?.wallets?.alibaba ?? null;
    const govDaily = govAli?.daily ?? null;
    const aliOv = overridesSnap?.active_overrides?.alibaba ?? null;
    const uiExemptDaily = Boolean(aliOv?.exempt_daily_quota);
    const govSpendablePct =
      decNum(govDaily?.today_allocation_pct) ??
      (decision ? decNum(decision.v42_spendable_today_pct) : null);
    const govUsedPctPool =
      decNum(govDaily?.today_used_pct) ?? (decision ? decNum(decision.spent_today_pct_pool) : null);
    const govLeftTodayPct =
      decNum(govDaily?.left_today_share_pct) ??
      (decision ? decNum(decision.v42_left_today_pct) : null);
    const governorDayCap =
      decision === null
        ? null
        : (decNum(decision.day_cap_console_credits) ?? decNum(decision.budget_today_est_credits));
    const fallbackAliReset = nextUtcClockIso(nowMs, 16, 0);
    const unlocksAt = ensureFutureIso(
      govDaily?.day_resets_at ??
        (decision !== null && typeof decision.own_day_flip_at === 'string'
          ? decision.own_day_flip_at
          : null),
      nowMs,
      fallbackAliReset,
    );
    const keyParked = keyActive === false;
    const halt =
      !uiExemptDaily &&
      (govAli?.halt === true ||
        govAli?.allow === false ||
        decision?.halt === true ||
        decision?.allow === false ||
        decision?.v42_parked === true);
    const fresh = reading.fresh && state !== null;

    // Stale/missing meter => reading lost: NULL numbers, never the stale
    // figures, never a zero (the meter's own stale verdict + the RET-936
    // serve-time age check are both applied by readAlibabaCreditsReading).
    const leftOverall = fresh && state ? state.pct_left : null;
    let allocationUnit: 'percent' | 'credits' = 'credits';
    let todayAllocation = fresh ? governorDayCap : null;
    let todayUsed = fresh && state ? state.used_today : null;
    let basePct: number | null = null;
    let rolloverPct: number | null = null;
    let reserveUnlockable = decision ? decNum(decision.reserve_unlocked_pct) : null;
    let reserveLocked = decision ? decNum(decision.reserve_locked_total_pct) : null;
    let mirroredLeftTodayPct: number | null = null;

    // Governor-as-Single-Source-of-Truth: whenever the governor publishes
    // canonical Owner-v4.2 % math (`v42_spendable_today_pct`), mirror it
    // verbatim so `/wallets/progress`, `/wallets/settings`, `/quota.json`, and
    // the Retena Quota Android app never diverge from the governor.
    if (fresh && state && govSpendablePct !== null) {
      allocationUnit = 'percent';
      todayAllocation = govSpendablePct;
      todayUsed =
        govUsedPctPool ??
        (state.used_today !== null && state.credits_total !== null && state.credits_total > 0
          ? round((state.used_today / state.credits_total) * 100, 2)
          : 0);
      basePct = decNum(govDaily?.base_pct) ?? (decision ? decNum(decision.base_pct) : null);
      rolloverPct =
        decNum(govDaily?.rollover_pct) ?? (decision ? decNum(decision.rollover_pool_pct) : null);
      reserveUnlockable = reserveUnlockable ?? 0;
      reserveLocked = reserveLocked ?? 0;
      mirroredLeftTodayPct = govLeftTodayPct;
    } else if (fresh && state && todayAllocation === null && leftOverall !== null) {
      allocationUnit = 'percent';
      // 30-day monthly chained allowance (Owner Standing Order 2026-12-21):
      //   daily_slice = 100% / 30 = 3.3333%/day (3.33% base, NO reserve).
      //   future_days = floor((reset_at - now) / 24h) full days remaining after today.
      //   effective_floor = future_days * 3.3333% (e.g. Day 10 => 66.67% floor, Day 17 => 43.33% floor).
      //   day_start_left = left_overall + used_today_pct (unused prior days roll over 100% to next day!).
      const MONTH_DAYS = 30;
      const DAILY_SLICE_PCT = 100 / MONTH_DAYS; // 3.333333...%
      const DAILY_BASE_PCT = round(DAILY_SLICE_PCT, 2); // 3.33%
      const resetMs = state.reset_at ? Date.parse(state.reset_at) : NaN;
      const futureDays =
        Number.isFinite(resetMs) && resetMs > nowMs
          ? Math.min(MONTH_DAYS - 1, Math.max(0, Math.floor((resetMs - nowMs) / 86_400_000)))
          : 20;
      const usedTodayPct =
        state.used_today !== null && state.credits_total !== null && state.credits_total > 0
          ? round((state.used_today / state.credits_total) * 100, 2)
          : 0;
      const dayStartLeftPct = Math.min(100, leftOverall + usedTodayPct);
      const effectiveFloor = futureDays * DAILY_SLICE_PCT;

      reserveUnlockable = 0;
      reserveLocked = 0;
      basePct = DAILY_BASE_PCT;
      todayAllocation = round(Math.max(0, dayStartLeftPct - effectiveFloor), 2);
      todayUsed = usedTodayPct;
      rolloverPct = round(Math.max(0, todayAllocation - DAILY_BASE_PCT), 2);
    }

    let todayLeft =
      todayAllocation !== null && todayUsed !== null
        ? round(Math.max(0, todayAllocation - todayUsed), 6)
        : null;
    if (fresh && uiExemptDaily && leftOverall !== null) {
      allocationUnit = 'percent';
      const usedNow = typeof todayUsed === 'number' ? todayUsed : 0;
      todayAllocation = round(Math.max(todayAllocation ?? 0, leftOverall + usedNow), 2);
      todayLeft = round(Math.max(todayLeft ?? 0, leftOverall), 2);
      mirroredLeftTodayPct = null;
    }
    const leftTodayPct =
      mirroredLeftTodayPct !== null
        ? round(Math.max(0, Math.min(100, mirroredLeftTodayPct)), 2)
        : todayAllocation !== null && todayAllocation > 0 && todayLeft !== null
          ? round((todayLeft / todayAllocation) * 100, 2)
          : todayAllocation === 0 && todayUsed !== null
            ? 0
            : null;
    const errorCode =
      reading.file_error ?? (fresh ? (state?.error ?? null) : (state?.error ?? 'stale_reading'));
    const stateCode: PublicQuotaWalletV2['state_code'] = !fresh
      ? keyParked
        ? 'parked'
        : halt
          ? 'halted'
          : 'error'
      : keyParked
        ? 'parked'
        : halt
          ? 'halted'
          : 'running';

    const aliTotalDays =
      typeof govDaily?.total_days === 'number' && govDaily.total_days > 0
        ? govDaily.total_days
        : 30;
    const aliResetMs = state?.reset_at ? Date.parse(state.reset_at) : NaN;
    const aliDerivedRemDays =
      Number.isFinite(aliResetMs) && aliResetMs > nowMs
        ? Math.min(aliTotalDays - 1, Math.max(0, Math.floor((aliResetMs - nowMs) / 86_400_000)))
        : typeof govDaily?.day_number === 'number'
          ? Math.max(0, aliTotalDays - govDaily.day_number)
          : null;
    const aliRemainingDays =
      typeof govDaily?.remaining_days === 'number' && Number.isFinite(govDaily.remaining_days)
        ? govDaily.remaining_days
        : aliDerivedRemDays;
    const alibabaPace = computeWalletPaceGear({
      actualLeftPct: leftOverall,
      remainingDays: aliRemainingDays,
      totalDays: aliTotalDays,
      exemptDailyQuota: fresh && uiExemptDaily,
    });

    return {
      name: 'ALIBABA',
      plan_name: PLAN_CHIP_BY_NAME.ALIBABA,
      expected_left_pct: alibabaPace.expected_left_pct,
      margin_pct: alibabaPace.margin_pct,
      pace_gear: alibabaPace.pace_gear,
      bypass_peak_hours: Boolean(aliOv?.bypass_peak_hours),
      source: ALIBABA_QUOTA_SOURCE,
      // Percent fields of the v1-shaped card stay null: the ALIBABA pool is
      // a monthly credit pool, so its day numbers are credits, not %.
      used_today_pct: allocationUnit === 'percent' ? todayUsed : null,
      allowed_today_pct: allocationUnit === 'percent' ? todayAllocation : null,
      base_pct: basePct,
      reserve_today_pct: reserveUnlockable,
      rollover_pct: rolloverPct,
      day_resets_at: unlocksAt,
      five_h_used_pct: null,
      five_h_resets_at: null,
      five_h_rule: 'none (monthly credit pool — the token plan exposes no 5-hour window)',
      weekly_used_pct: leftOverall === null ? null : round(100 - leftOverall, 2),
      weekly_pct_left: leftOverall,
      weekly_resets_at: fresh && state ? state.reset_at : null,
      pace: null,
      parked: halt || keyParked,
      stale: !fresh,
      polled_at: state?.read_at ?? null,
      limit_exposed: true,
      counter: null,
      note: fresh
        ? 'monthly credit pool from the credits meter · day figures from the governor plan-day budget'
        : `credits meter reading lost (${errorCode ?? 'unknown'}) — numbers held back until a fresh read`,
      // RET-1008-A additive fields.
      display_name: displayNameOf('ALIBABA'),
      color: null,
      published: fresh && (leftOverall !== null || todayAllocation !== null || todayUsed !== null),
      left_overall_pct: leftOverall,
      left_overall: leftOverall,
      today_allocation: todayAllocation,
      today_used: todayUsed,
      today_left: todayLeft,
      left_today: todayLeft,
      left_today_pct: leftTodayPct,
      allocation_unit: allocationUnit,
      reserve_locked: reserveLocked,
      reserve_unlockable: reserveUnlockable,
      state: fresh ? stateCode : 'reading lost',
      state_code: stateCode,
      unlocks_at: unlocksAt,
      last_reading_at: state?.read_at ?? null,
      error: errorCode,
    };
  }

  /** Build one wallet row from live sources, falling back to last-known. */
  private buildRow(
    name: PublicWalletName,
    entry: PublicWalletEntry,
    snapshot: ZaiQuotaSnapshot,
    ration: RationState,
    nowMs: number,
    staleFeed: boolean,
  ): PublicQuotaWallet {
    const cached = this.lastKnown.get(name) ?? null;
    const notes: string[] = [];
    /** True when any number in this row came from the last-known cache. */
    let substituted = false;

    // --- provider-own readings (from the quota feed) -----------------------
    let weeklyLeft: number | null = null;
    let weeklyReset: string | null = null;
    let fiveHLeft: number | null = null;
    let fiveHReset: string | null = null;
    let polledAt: string | null = null;
    let providerFresh = false;
    for (const key of entry.memberKeys) {
      const reading = snapshot.labels[key.label];
      const seenAt = reading?.seen_at ?? null;
      const seenMs = seenAt ? Date.parse(seenAt) : NaN;
      const isStale = !Number.isFinite(seenMs) || nowMs - seenMs > QUOTA_STALE_AFTER_MS;
      if (isStale) continue;
      providerFresh = true;
      if (polledAt === null || seenMs > Date.parse(polledAt)) polledAt = seenAt;
      if (typeof reading.weekly_pct_left === 'number') {
        weeklyLeft =
          weeklyLeft === null
            ? reading.weekly_pct_left
            : Math.min(weeklyLeft, reading.weekly_pct_left);
      }
      if (typeof reading.five_h_pct_left === 'number') {
        fiveHLeft =
          fiveHLeft === null
            ? reading.five_h_pct_left
            : Math.min(fiveHLeft, reading.five_h_pct_left);
      }
      if (typeof reading.weekly_reset_at === 'string') weeklyReset = reading.weekly_reset_at;
      if (typeof reading.five_h_reset_at === 'string') fiveHReset = reading.five_h_reset_at;
    }
    if (!providerFresh) {
      if (!staleFeed) notes.push('no fresh provider reading for this wallet');
      if (weeklyLeft === null && cached?.row.weekly_pct_left != null) {
        weeklyLeft = cached.row.weekly_pct_left;
        weeklyReset = weeklyReset ?? cached.row.weekly_reset_at;
        substituted = true;
      }
      if (fiveHLeft === null && cached?.row.five_h_pct_left != null) {
        fiveHLeft = cached.row.five_h_pct_left;
        fiveHReset = fiveHReset ?? cached.row.five_h_reset_at;
        substituted = true;
      }
    }

    // --- day maths (the published governor state) --------------------------
    let usedToday: number | null = null;
    let allowedToday: number | null = null;
    let weeklySpent: number | null = null;
    let base: number | null = null;
    let reserve: number | null = null;
    let rollover: number | null = null;
    let floor: number | null = null;
    let haltedByGovernor = false;
    let accountNumbersKnown = false;
    /** The governor's own published usable line, when it publishes one. */
    let governorUsable: number | null = null;
    /** The wallet's OWN day clock (the governor's published day numbers). */
    let dayNumber: number | null = null;
    let dayIndex: number | null = null;
    let weekResetAt: string | null = null;
    let rationModel: string | null = null;
    for (const account of entry.accountNames) {
      const status = ration.accounts[account];
      if (!status) continue;
      const decision = status.decision ?? {};
      accountNumbersKnown = true;
      usedToday = pickSum(usedToday, decNum(decision.spent_today_pct ?? status.spent_today_pct));
      governorUsable = pickSum(
        governorUsable,
        decNum(decision.usable_pct ?? decision.available_pct),
      );
      weeklySpent = pickMax(weeklySpent, decNum(status.spent_week_pct));
      base = pickSum(base, decNum(decision.base_pct));
      reserve = pickSum(reserve, decNum(decision.reserve_pct));
      rollover = pickSum(rollover, decNum(decision.rollover_pool_pct));
      floor = pickSum(floor, decNum(decision.floor_pct));
      if (decision.halt === true || decision.allow === false) haltedByGovernor = true;
      // Day numbers are per-wallet: each wallet runs its own day clock.
      if (dayNumber === null) dayNumber = decNum(decision.day_number);
      if (dayIndex === null) dayIndex = decNum(decision.day_index);
      if (rationModel === null && typeof decision.ration_model === 'string') {
        rationModel = decision.ration_model;
      }
      if (weekResetAt === null) {
        const anchorEpoch = decNum(decision.anchor?.anchor_epoch);
        weekResetAt = anchorEpoch === null ? null : new Date(anchorEpoch * 1000).toISOString();
      }
    }
    if (!accountNumbersKnown) {
      if (ration.available) notes.push('no ration account published for this wallet');
      if (cached) {
        usedToday = usedToday ?? cached.row.used_today_pct;
        allowedToday = allowedToday ?? cached.row.allowed_today_pct;
        weeklySpent = weeklySpent ?? cached.row.weekly_spent_pct;
        base = base ?? cached.row.formula.base_pct;
        reserve = reserve ?? cached.row.formula.reserve_pct;
        rollover = rollover ?? cached.row.formula.rollover_pool_pct;
        floor = floor ?? cached.row.formula.floor_pct;
        if (usedToday !== null || allowedToday !== null) substituted = true;
      }
    }
    // The owner's arithmetic IS the display contract: allowed-today =
    // base + reserve + rollover, and the line is capped by the governor's own
    // published usable value. The governor can publish the reserve and the
    // rollover pool as the SAME money (zai-max day 2: reserve 4.2857 and
    // rollover pool 4.2857, usable 14.2857), so summing all three would
    // double-count it. Allowed = min(governor usable, base+reserve+rollover);
    // the strip then carries base, the reserve, and whatever rollover is left
    // of the line — so the visible sum always equals the published line.
    if (base !== null && reserve !== null && rollover !== null) {
      const sum = base + reserve + rollover;
      allowedToday = governorUsable === null ? sum : Math.min(governorUsable, sum);
      if (allowedToday < base) {
        base = allowedToday;
        reserve = 0;
        rollover = 0;
      } else {
        const reserveRoom = allowedToday - base;
        if (reserve > reserveRoom) reserve = reserveRoom;
        rollover = allowedToday - base - reserve;
      }
    } else if (allowedToday === null) {
      allowedToday = governorUsable;
    }

    // --- pace + projection (mirror of the console's day maths) -------------
    const dayEpoch = ration.day_epoch;
    const elapsedH =
      dayEpoch === null || dayEpoch === undefined
        ? null
        : Math.max(0, (nowMs / 1000 - dayEpoch) / 3600);
    const workingHoursLeft = elapsedH === null ? null : Math.max(0, WORKING_DAY_HOURS - elapsedH);
    const pacePerH =
      elapsedH === null || elapsedH <= 0 || usedToday === null ? null : usedToday / elapsedH;
    const projectedEnd =
      pacePerH === null || workingHoursLeft === null || usedToday === null
        ? null
        : usedToday + pacePerH * workingHoursLeft;
    const pace = this.paceStatus(allowedToday, usedToday, elapsedH);
    const projection =
      allowedToday === null ||
      usedToday === null ||
      pacePerH === null ||
      projectedEnd === null ||
      workingHoursLeft === null
        ? null
        : this.projectionText(allowedToday, usedToday, pacePerH, projectedEnd, workingHoursLeft);

    const row: PublicQuotaWallet = {
      name,
      display_name: displayNameOf(name),
      source: sourceOf(entry.memberKeys.map((k) => k.provider)),
      parked: entry.parked,
      halted: entry.parked || haltedByGovernor,
      used_today_pct: usedToday,
      allowed_today_pct: allowedToday,
      weekly_pct_left: weeklyLeft,
      weekly_reset_at: weeklyReset,
      five_h_pct_left: fiveHLeft,
      five_h_reset_at: fiveHReset,
      weekly_spent_pct: weeklySpent,
      day_number: dayNumber,
      day_index: dayIndex,
      day_start_utc: ration.day_start_utc,
      week_reset_at: weekResetAt,
      ration_model: rationModel,
      pace,
      pace_pct_per_h: pacePerH === null ? null : round(pacePerH, 4),
      projected_end_pct: projectedEnd === null ? null : round(projectedEnd, 3),
      working_hours_left: workingHoursLeft === null ? null : round(workingHoursLeft, 3),
      projection,
      formula: {
        label: 'allowed today',
        base_pct: base,
        reserve_pct: reserve,
        rollover_pool_pct: rollover,
        floor_pct: floor,
        allowed_today_pct: allowedToday,
      },
      stale: !providerFresh || staleFeed || !accountNumbersKnown,
      polled_at: polledAt ?? cached?.at ?? snapshot.polled_at ?? null,
      published: usedToday !== null || allowedToday !== null || weeklyLeft !== null,
      note: notes.length > 0 ? notes.join(' · ') : null,
      color: entry.color,
    };
    if (substituted) {
      row.note = [row.note, 'last known values shown'].filter(Boolean).join(' · ');
    }
    return row;
  }

  /** Pace status vs an even spread of the allowed line over the working day. */
  private paceStatus(
    allowedToday: number | null,
    usedToday: number | null,
    elapsedH: number | null,
  ): PublicPace | null {
    if (allowedToday === null || usedToday === null || elapsedH === null) return null;
    if (usedToday > allowedToday) return 'FAST';
    const expected = allowedToday * (elapsedH / WORKING_DAY_HOURS);
    if (expected < PACE_MIN_EXPECTED_PCT) return 'ON_PACE';
    const ratio = usedToday / expected;
    if (ratio >= PACE_FAST_RATIO) return 'FAST';
    if (ratio <= PACE_SLOW_RATIO) return 'SLOW';
    return 'ON_PACE';
  }

  /** The owner's projection phrasing, computed server-side. */
  private projectionText(
    allowedToday: number,
    usedToday: number,
    pacePerH: number,
    projectedEnd: number,
    workingHoursLeft: number,
  ): string {
    const remaining = allowedToday - usedToday;
    if (remaining <= 0) return `over today's line by ${Math.abs(remaining).toFixed(1)}%`;
    if (pacePerH <= 0) return `${remaining.toFixed(1)}% left at curfew`;
    const hoursToLine = remaining / pacePerH;
    if (hoursToLine <= workingHoursLeft) {
      return `at this pace: line reached in ~${hoursToLine.toFixed(1)}h`;
    }
    const leftAtCurfew = Math.max(0, allowedToday - projectedEnd);
    return `at this pace: ${leftAtCurfew.toFixed(1)}% left at curfew`;
  }

  /** A canonical wallet with no DB row: present, unpublished, never hidden. */
  private absentRow(name: PublicWalletName, tenantPinned: boolean): PublicQuotaWallet {
    const cached = this.lastKnown.get(name) ?? null;
    if (cached) {
      return { ...cached.row, stale: true, note: 'wallet row missing — last known values shown' };
    }
    return {
      name,
      display_name: displayNameOf(name),
      source: 'mixed',
      parked: false,
      halted: false,
      used_today_pct: null,
      allowed_today_pct: null,
      weekly_pct_left: null,
      weekly_reset_at: null,
      five_h_pct_left: null,
      five_h_reset_at: null,
      weekly_spent_pct: null,
      day_number: null,
      day_index: null,
      day_start_utc: null,
      week_reset_at: null,
      ration_model: null,
      pace: null,
      pace_pct_per_h: null,
      projected_end_pct: null,
      working_hours_left: null,
      projection: null,
      formula: {
        label: 'allowed today',
        base_pct: null,
        reserve_pct: null,
        rollover_pool_pct: null,
        floor_pct: null,
        allowed_today_pct: null,
      },
      stale: true,
      polled_at: null,
      published: false,
      note: tenantPinned ? 'wallet not configured on this deployment' : 'no wallets configured',
      color: null,
    };
  }

  /** Cache rows that carry numbers; persist atomically; never throw. */
  private updateLastKnown(wallets: Record<PublicQuotaWallet['name'], PublicQuotaWallet>): void {
    const at = new Date().toISOString();
    let dirty = false;
    for (const row of Object.values(wallets)) {
      if (!row.published) continue;
      const prev = this.lastKnown.get(row.name);
      // Never overwrite a fresh cached row with a stale rebuild — but do
      // overwrite with fresh data, or stale-with-fresher-governor-numbers.
      if (prev && prev.row.stale === false && row.stale === true) continue;
      this.lastKnown.set(row.name, { row, at });
      dirty = true;
    }
    if (!dirty) return;
    const payload: LastKnownFile = {
      saved_at: at,
      wallets: Object.fromEntries(
        [...this.lastKnown.entries()].map(([name, entry]) => [name, entry]),
      ) as LastKnownFile['wallets'],
      openai_day_anchor: this.openaiDayAnchor,
    };
    const path = publicQuotaFilePath();
    this.writeChain = this.writeChain
      .then(() => {
        try {
          const tmp = `${path}.tmp`;
          writeFileSync(tmp, JSON.stringify(payload));
          renameSync(tmp, path);
        } catch (error) {
          this.logger.warn(`public-quota: could not persist last-known rows: ${error}`);
        }
      })
      .catch(() => undefined);
  }

  /** Lazy-load the persisted last-known rows once per process. */
  private ensureLastKnownLoaded(): void {
    if (this.lastKnownLoaded) return;
    this.lastKnownLoaded = true;
    let raw: string;
    try {
      raw = readFileSync(publicQuotaFilePath(), 'utf8');
    } catch {
      return; // No file yet — an empty cache is a valid state.
    }
    try {
      const parsed = JSON.parse(raw) as LastKnownFile;
      for (const [name, entry] of Object.entries(parsed.wallets ?? {})) {
        if (!entry?.row) continue;
        if (!(PUBLIC_WALLET_NAMES as readonly string[]).includes(name)) continue;
        this.lastKnown.set(name as PublicWalletName, { row: entry.row, at: entry.at });
      }
      if (
        parsed.openai_day_anchor &&
        typeof parsed.openai_day_anchor.reset_at === 'string' &&
        typeof parsed.openai_day_anchor.day_number === 'number' &&
        typeof parsed.openai_day_anchor.day_start_left_pct === 'number'
      ) {
        this.openaiDayAnchor = parsed.openai_day_anchor;
      }
    } catch (error) {
      this.logger.warn(`public-quota: last-known file unreadable, ignoring: ${error}`);
    }
  }
}

/** Next upcoming occurrence of `hourUtc:minUtc:secUtc` strictly after `nowMs`, as ISO UTC. */
function nextUtcClockIso(nowMs: number, hourUtc: number, minUtc: number, secUtc = 0): string {
  const d = new Date(nowMs);
  const candidate = Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate(),
    hourUtc,
    minUtc,
    secUtc,
    0,
  );
  return new Date(candidate > nowMs ? candidate : candidate + 86_400_000).toISOString();
}

/**
 * Next daily reset synced to the wallet's own weekly reset time-of-day
 * (e.g. OpenAI weekly reset at 21:43:25Z -> daily reset at 21:43:25Z = 5:43 PM SDQ).
 */
function nextAnchorClockIso(
  nowMs: number,
  anchorIso: string | null,
  fallbackHourUtc: number,
  fallbackMinUtc: number,
): string {
  if (anchorIso) {
    const ms = Date.parse(anchorIso);
    if (Number.isFinite(ms)) {
      const a = new Date(ms);
      return nextUtcClockIso(nowMs, a.getUTCHours(), a.getUTCMinutes(), a.getUTCSeconds());
    }
  }
  return nextUtcClockIso(nowMs, fallbackHourUtc, fallbackMinUtc);
}
