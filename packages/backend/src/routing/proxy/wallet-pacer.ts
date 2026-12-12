/**
 * Smooth Budget-Driven Request Pacer (RET-1211) — pure, zero-dependency decision core.
 *
 * Keeps volume worker traffic paced proportionally to remaining wallet runway
 * while guaranteeing:
 *  - P0 (owner answers, KaanAssistV2, OV, architect, cos-*, retena-prod) and
 *    P1 (reviewers, integrators, finishers, >=50% card progress) NEVER wait (0 ms).
 *  - Under-budget traffic NEVER waits (0 ms, D-2026-12-06-01).
 *  - Missing or non-finite telemetry fails open (0 ms).
 *  - Over-budget P2 traffic is smoothed up to WALLET_MAX_PACE_DELAY_MS (15_000 ms),
 *    safely below first-byte timeouts and inside KV prompt-cache TTL.
 *  - Watermarks classify wallets into healthy (>15%), soft_drain (<=15%), and
 *    hard_park (<=5%) for sticky runway-based selection.
 */

export type WalletPacerMode = 'off' | 'shadow' | 'enforce';

export type WalletWatermark = 'healthy' | 'soft_drain' | 'hard_park';

export type PacerPriority = 'P0' | 'P1' | 'P2';

export type WalletPaceReason =
  | 'priority_exempt'
  | 'missing_telemetry'
  | 'under_budget'
  | 'over_budget';

export const WALLET_PACER_MODE_ENV = 'MANIFEST_WALLET_PACER_MODE';
export const WALLET_SOFT_DRAIN_PCT = 15;
export const WALLET_HARD_FLOOR_PCT = 5;
export const WALLET_MAX_PACE_DELAY_MS = 15_000;
export const WALLET_BASE_PACE_DELAY_MS = 1_500;

const DEFAULT_MIN_HOURS_TO_RESET = 0.25;

export interface WalletRunwayInput {
  /** Wallet identifier / label returned by selectBestWallet. */
  label: string;
  /** Remaining quota percentage in [0, 100]. */
  pctLeft: number;
  /** Hours remaining until quota resets. */
  hoursToReset: number;
  /** True when the wallet is paused or disabled. */
  paused?: boolean;
  /** False when the connection row is inactive. */
  isActive?: boolean;
  /** Number of active/in-flight lanes currently running on this wallet (optional, defaults to 0). */
  runningCount?: number;
  /** Observed burn rate in percentage points per hour (optional, defaults to 0). */
  burnPctPerHour?: number;
}

export interface SelectBestWalletOptions {
  softDrainPct?: number;
  hardFloorPct?: number;
  minHoursToReset?: number;
}

export interface PacerPriorityContext {
  tierName?: string | null;
  agentName?: string | null;
  triggerHeader?: string | null;
  priorityHeader?: string | null;
  cardProgress?: number | null;
}

export interface WalletPaceInput extends PacerPriorityContext {
  /** Remaining quota percentage in [0, 100]. */
  pctLeft?: number | null;
  /** Hours remaining until quota resets. */
  hoursToReset?: number | null;
  /** Observed burn rate in percentage points per minute. */
  burnPctPerMin?: number | null;
  /** Optional explicit priority override. */
  priority?: PacerPriority;
  /** Optional base delay override in milliseconds (default WALLET_BASE_PACE_DELAY_MS). */
  baseDelayMs?: number;
  /** Optional max delay cap in milliseconds (default WALLET_MAX_PACE_DELAY_MS). */
  maxDelayMs?: number;
}

export interface WalletPaceDecision {
  delayMs: number;
  priority: PacerPriority;
  reason: WalletPaceReason;
  sustainableRatePctPerMin: number;
  burnRatio: number;
}

/** Parse MANIFEST_WALLET_PACER_MODE; invalid or absent values default to 'off' (fail-safe). */
export function resolveWalletPacerMode(envValue?: string | null): WalletPacerMode {
  const value = (envValue ?? '').trim().toLowerCase();
  if (value === 'shadow') return 'shadow';
  if (value === 'enforce') return 'enforce';
  return 'off';
}

/**
 * Classify a wallet's remaining percentage into healthy, soft_drain, or hard_park.
 * Non-finite inputs fail open to 'healthy'.
 */
export function classifyWalletWatermark(
  pctLeft: number,
  softDrainPct = WALLET_SOFT_DRAIN_PCT,
  hardFloorPct = WALLET_HARD_FLOOR_PCT,
): WalletWatermark {
  if (!Number.isFinite(pctLeft)) return 'healthy';
  if (pctLeft <= hardFloorPct) return 'hard_park';
  if (pctLeft <= softDrainPct) return 'soft_drain';
  return 'healthy';
}

/**
 * Pick the healthy, non-paused wallet with the highest deficit-weighted and
 * `/(active + 1)` load-balanced sticky runway score:
 *  - Sustainable rate: `sustainable = pctLeft / max(hoursToReset, 0.25)`
 *  - Burn deficit: `deficit = sustainable - max(0, burnPctPerHour ?? 0)`
 *  - Active-lane balancing: divide by `(max(0, runningCount ?? 0) + 1)`
 * When at least one healthy wallet has positive burn deficit (`deficit > 0`),
 * the highest `deficit / (active + 1)` wins. If all healthy wallets are
 * burning at or above their sustainable rate, falls back to the highest
 * overburn-adjusted score `(sustainable * (sustainable / burn)) / (active + 1)`.
 * Skips soft_drain, hard_park, paused/inactive, and non-finite entries.
 */
export function selectBestWallet(
  wallets: readonly WalletRunwayInput[],
  opts?: SelectBestWalletOptions,
): string | null {
  const softDrainPct =
    opts?.softDrainPct !== undefined && Number.isFinite(opts.softDrainPct)
      ? opts.softDrainPct
      : WALLET_SOFT_DRAIN_PCT;
  const hardFloorPct =
    opts?.hardFloorPct !== undefined && Number.isFinite(opts.hardFloorPct)
      ? opts.hardFloorPct
      : WALLET_HARD_FLOOR_PCT;
  const minHours =
    opts?.minHoursToReset !== undefined &&
    Number.isFinite(opts.minHoursToReset) &&
    opts.minHoursToReset > 0
      ? opts.minHoursToReset
      : DEFAULT_MIN_HOURS_TO_RESET;

  let bestDeficitLabel: string | null = null;
  let bestDeficitScore = -Infinity;
  let bestFallbackLabel: string | null = null;
  let bestFallbackScore = -Infinity;

  for (const wallet of wallets) {
    if (!wallet || typeof wallet.label !== 'string' || !wallet.label.trim()) continue;
    if (wallet.paused === true || wallet.isActive === false) continue;
    if (!Number.isFinite(wallet.pctLeft) || !Number.isFinite(wallet.hoursToReset)) continue;
    if (classifyWalletWatermark(wallet.pctLeft, softDrainPct, hardFloorPct) !== 'healthy') {
      continue;
    }

    const effectiveHours = Math.max(wallet.hoursToReset, minHours);
    const sustainable = wallet.pctLeft / effectiveHours;
    const burn =
      typeof wallet.burnPctPerHour === 'number' &&
      Number.isFinite(wallet.burnPctPerHour) &&
      wallet.burnPctPerHour > 0
        ? wallet.burnPctPerHour
        : 0;
    const active =
      typeof wallet.runningCount === 'number' &&
      Number.isFinite(wallet.runningCount) &&
      wallet.runningCount > 0
        ? wallet.runningCount
        : 0;
    const divisor = active + 1;
    const deficit = sustainable - burn;

    if (deficit > 0) {
      const deficitScore = deficit / divisor;
      if (deficitScore > bestDeficitScore) {
        bestDeficitScore = deficitScore;
        bestDeficitLabel = wallet.label;
      }
    }

    const fallbackBase =
      burn > 0 && sustainable > 0 ? sustainable * (sustainable / burn) : Math.max(0, sustainable);
    const fallbackScore = fallbackBase / divisor;
    if (fallbackScore > bestFallbackScore) {
      bestFallbackScore = fallbackScore;
      bestFallbackLabel = wallet.label;
    }
  }

  return bestDeficitLabel ?? bestFallbackLabel;
}

function normalized(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function matchesExactOrDashPrefix(value: string, target: string): boolean {
  return value === target || value.startsWith(`${target}-`);
}

function isP0Identity(value: string): boolean {
  if (!value) return false;
  if (value === 'kaanassistv2') return true;
  if (matchesExactOrDashPrefix(value, 'ov')) return true;
  if (matchesExactOrDashPrefix(value, 'cr-architect')) return true;
  if (matchesExactOrDashPrefix(value, 'ccr-architect')) return true;
  if (value === 'cos' || value.startsWith('cos-')) return true;
  if (value === 'retena-prod') return true;
  return false;
}

function isP1Identity(value: string): boolean {
  if (!value) return false;
  return (
    matchesExactOrDashPrefix(value, 'cr-reviewer') ||
    matchesExactOrDashPrefix(value, 'ccr-reviewer') ||
    matchesExactOrDashPrefix(value, 'cr-integrator') ||
    matchesExactOrDashPrefix(value, 'ccr-integrator')
  );
}

/**
 * Classify request urgency:
 *  - P0: owner-answer / owner-* trigger, KaanAssistV2, OV, cr-architect, ccr-architect, cos-*, retena-prod
 *  - P1: cr-reviewer, ccr-reviewer, cr-integrator, ccr-integrator, priorityHeader === 'finisher', cardProgress >= 0.5
 *  - P2: all other volume workers
 */
export function classifyPacerPriority(ctx: PacerPriorityContext = {}): PacerPriority {
  const trigger = normalized(ctx.triggerHeader);
  if (trigger === 'owner-answer' || trigger.startsWith('owner-')) {
    return 'P0';
  }

  const tier = normalized(ctx.tierName);
  const agent = normalized(ctx.agentName);
  if (isP0Identity(tier) || isP0Identity(agent)) {
    return 'P0';
  }

  const priorityHeader = normalized(ctx.priorityHeader);
  if (priorityHeader === 'finisher') {
    return 'P1';
  }
  if (
    typeof ctx.cardProgress === 'number' &&
    Number.isFinite(ctx.cardProgress) &&
    ctx.cardProgress >= 0.5
  ) {
    return 'P1';
  }
  if (isP1Identity(tier) || isP1Identity(agent)) {
    return 'P1';
  }

  return 'P2';
}

function hasValidTelemetry(
  pctLeft: number | null | undefined,
  hoursToReset: number | null | undefined,
  burnPctPerMin: number | null | undefined,
): boolean {
  return (
    typeof pctLeft === 'number' &&
    Number.isFinite(pctLeft) &&
    pctLeft >= 0 &&
    typeof hoursToReset === 'number' &&
    Number.isFinite(hoursToReset) &&
    hoursToReset > 0 &&
    typeof burnPctPerMin === 'number' &&
    Number.isFinite(burnPctPerMin) &&
    burnPctPerMin >= 0
  );
}

/**
 * Compute smooth pacing delay for a single request.
 * Never delays P0/P1, never delays when under sustainable burn rate, and fails open on bad telemetry.
 */
export function computeWalletPaceDelay(input: WalletPaceInput): WalletPaceDecision {
  const priority = input.priority ?? classifyPacerPriority(input);
  const baseDelayMs =
    typeof input.baseDelayMs === 'number' &&
    Number.isFinite(input.baseDelayMs) &&
    input.baseDelayMs >= 0
      ? input.baseDelayMs
      : WALLET_BASE_PACE_DELAY_MS;
  const maxDelayMs =
    typeof input.maxDelayMs === 'number' &&
    Number.isFinite(input.maxDelayMs) &&
    input.maxDelayMs >= 0
      ? input.maxDelayMs
      : WALLET_MAX_PACE_DELAY_MS;

  const validTelemetry = hasValidTelemetry(
    input.pctLeft,
    input.hoursToReset,
    input.burnPctPerMin,
  );

  const sustainableRatePctPerMin = validTelemetry
    ? (input.pctLeft as number) / ((input.hoursToReset as number) * 60)
    : 0;

  let burnRatio = 0;
  if (validTelemetry) {
    const burn = input.burnPctPerMin as number;
    if (sustainableRatePctPerMin > 0) {
      burnRatio = burn / sustainableRatePctPerMin;
    } else if (burn > 0) {
      burnRatio = Number.POSITIVE_INFINITY;
    }
  }

  if (priority === 'P0' || priority === 'P1') {
    return {
      delayMs: 0,
      priority,
      reason: 'priority_exempt',
      sustainableRatePctPerMin,
      burnRatio,
    };
  }

  if (!validTelemetry) {
    return {
      delayMs: 0,
      priority,
      reason: 'missing_telemetry',
      sustainableRatePctPerMin: 0,
      burnRatio: 0,
    };
  }

  const burn = input.burnPctPerMin as number;
  if (burn <= sustainableRatePctPerMin) {
    return {
      delayMs: 0,
      priority,
      reason: 'under_budget',
      sustainableRatePctPerMin,
      burnRatio,
    };
  }

  if (sustainableRatePctPerMin === 0) {
    return {
      delayMs: maxDelayMs,
      priority,
      reason: 'over_budget',
      sustainableRatePctPerMin: 0,
      burnRatio: Number.POSITIVE_INFINITY,
    };
  }

  const rawDelayMs = Math.round(baseDelayMs * (burnRatio - 1));
  const delayMs = Math.min(maxDelayMs, Math.max(0, rawDelayMs));

  return {
    delayMs,
    priority,
    reason: 'over_budget',
    sustainableRatePctPerMin,
    burnRatio,
  };
}
