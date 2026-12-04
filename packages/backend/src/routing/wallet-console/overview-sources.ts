import { readFileSync, statSync } from 'fs';

/**
 * Published-state readers for the wallet-console overview feed (RET-856-A).
 *
 * The feed READS the governor's published files — it never re-implements
 * the governor's math. Every source is env-overridable (the same fixture
 * pattern as `ration-state.ts`), every read degrades to a per-source stale
 * flag instead of an error (a missing or unreadable file is a truthful
 * note, never a 500), and every block carries the basis + read time of its
 * numbers so one bar can never mix bases (RET-856 accuracy receipt 1).
 */

/** Where a block's numbers came from, and how fresh they are. */
export interface SourceMeta {
  /** The file was present and parsed. */
  available: boolean;
  /** Why nothing was served (null when available). */
  unavailable_reason: string | null;
  /** The file's mtime, ISO — when the source was last written. */
  read_at: string | null;
  /** now - read_at > stale_after_seconds. Always true when unavailable. */
  stale: boolean;
  /** The freshness bar for this source (the UI's truthful-stale note). */
  stale_after_seconds: number;
  /** The file the numbers were read from (relative name). */
  source: string;
}

export interface SourceRead<T> {
  meta: SourceMeta;
  doc: T | null;
}

/** Freshness bars per source (seconds), chosen to the writers' cadence. */
export const STALE_AFTER = {
  ration: 900,
  providerClocks: 3600,
  enforceTick: 900,
  governorVerdict: 1800,
  walletState: 86400,
  capApplier: 7200,
} as const;

export const STATE_DIR = '/opt/data/shared/state';

export const SOURCE_FILES = {
  ration: { env: 'MANIFEST_RET670_RATION_FILE', default: `${STATE_DIR}/ret670-ration.json` },
  providerClocks: {
    env: 'MANIFEST_PROVIDER_CLOCKS_FILE',
    default: `${STATE_DIR}/provider-clocks.json`,
  },
  enforceTick: {
    env: 'MANIFEST_RET670_ENFORCE_TICK_FILE',
    default: `${STATE_DIR}/ret670-enforce-tick.json`,
  },
  governorVerdict: {
    env: 'MANIFEST_RET670_VERDICT_FILE',
    default: `${STATE_DIR}/ret670-verdict.json`,
  },
  walletState: {
    env: 'MANIFEST_RET844_WALLET_STATE_FILE',
    default: `${STATE_DIR}/ret844-wallet-state.json`,
  },
  capApplier: {
    env: 'MANIFEST_RET854_CAP_APPLIER_FILE',
    default: `${STATE_DIR}/ret854-cap-applier.jsonl`,
  },
} as const;

/**
 * Read one JSON source. Never throws: a missing/unparsable file answers
 * `available: false` with the reason and `stale: true` so the UI can say
 * WHICH source is dark instead of rendering a placeholder number.
 */
export function readJsonSource<T>(key: keyof typeof SOURCE_FILES, nowMs: number): SourceRead<T> {
  const { env, default: fallback } = SOURCE_FILES[key];
  const path = process.env[env] ?? fallback;
  const name = path.split('/').pop() ?? path;
  const meta: SourceMeta = {
    available: false,
    unavailable_reason: null,
    read_at: null,
    stale: true,
    stale_after_seconds: STALE_AFTER[key],
    source: name,
  };
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
    meta.read_at = new Date(statSync(path).mtimeMs).toISOString();
  } catch (error) {
    meta.unavailable_reason = `${name}: unreadable (${(error as Error).message.split('\n')[0]})`;
    return { meta, doc: null };
  }
  let doc: T;
  try {
    doc = JSON.parse(raw) as T;
  } catch (error) {
    meta.unavailable_reason = `${name}: unparsable (${(error as Error).message.split('\n')[0]})`;
    return { meta, doc: null };
  }
  meta.available = true;
  meta.unavailable_reason = null;
  meta.stale = nowMs - Date.parse(meta.read_at) > meta.stale_after_seconds * 1000;
  return { meta, doc };
}

/**
 * The LAST `pace_sample` row of the cap-applier journal (RET-854): the 5h
 * burn vs budget line. JSONL — read the tail, take the newest pace_sample
 * row; a journal without one serves a truthful unavailable note.
 */
export function readCapApplierSample(nowMs: number): SourceRead<PaceSampleRow | null> {
  const { env, default: fallback } = SOURCE_FILES.capApplier;
  const path = process.env[env] ?? fallback;
  const name = path.split('/').pop() ?? path;
  const meta: SourceMeta = {
    available: false,
    unavailable_reason: null,
    read_at: null,
    stale: true,
    stale_after_seconds: STALE_AFTER.capApplier,
    source: name,
  };
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
    meta.read_at = new Date(statSync(path).mtimeMs).toISOString();
  } catch (error) {
    meta.unavailable_reason = `${name}: unreadable (${(error as Error).message.split('\n')[0]})`;
    return { meta, doc: null };
  }
  meta.available = true;
  meta.stale = nowMs - Date.parse(meta.read_at) > meta.stale_after_seconds * 1000;
  const rows: PaceSampleRow[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed) as PaceSampleRow;
      if (row?.event === 'pace_sample') rows.push(row);
    } catch {
      // a torn tail line is a journal fact, not a feed error — skip it
    }
  }
  if (rows.length === 0) {
    meta.available = false;
    meta.unavailable_reason = `${name}: no pace_sample row yet`;
    return { meta, doc: null };
  }
  return { meta, doc: rows[rows.length - 1] };
}

/** One ret854-cap-applier.jsonl pace_sample row (the 5h slope). */
export interface PaceSampleRow {
  event?: string;
  ts?: string;
  pct_left?: number | null;
  burn_per_min?: number | null;
  budget_per_min?: number | null;
  minutes_left?: number | null;
  hot_minutes?: number | null;
  cap?: number | null;
  wallet?: string | null;
}

/** One room's provider clock row (provider-clocks.json wallets.<a>.labels.<L>). */
export interface ProviderClockLabel {
  five_h_pct_left?: number | null;
  five_h_reset_at?: string | null;
  five_h_spent_pct?: number | null;
  weekly_pct_left?: number | null;
  weekly_reset_at?: string | null;
  weekly_spent_pct?: number | null;
  seen_at?: string | null;
  plan_level?: string | null;
}

export interface ProviderClocksDoc {
  wallets?: Record<string, { labels?: Record<string, ProviderClockLabel> } | undefined>;
}

/** The enforce-tick's per-account decision (the verdict source). */
export interface TickDecision {
  account?: string;
  allow?: boolean;
  halt?: boolean;
  usable_pct?: number | null;
  spent_today_pct?: number | null;
  remaining_today_pct?: number | null;
  own_day_flip_at?: string | null;
  own_day_anchor_utc?: string | null;
  paused_by_owner?: boolean;
  owner_intent?: { action?: string | null; at?: string | null; actor?: string | null } | null;
  drain_window?: boolean;
  drain_day?: boolean;
  v41_parked?: boolean;
  v42_parked?: boolean;
  v42_provider_truth?: {
    v42_spendable_today_pct?: number | null;
    v42_left_today_pct?: number | null;
    v42_read_at?: string | null;
  } | null;
  reasons?: string[];
}

export interface EnforceTickDoc {
  updated_at?: number | null;
  last_decisions?: Record<string, { decision?: TickDecision | null } | undefined>;
  wallet_key_state?: Record<string, boolean | undefined>;
}

/** ret844-wallet-state.json — the fleet routing state. */
export interface WalletRoutingStateDoc {
  state?: string | null;
  last_flip_at?: string | null;
  flips_today?: number | null;
  both_dry_pinged_at?: string | null;
}

/** ret670-verdict.json — the per-chain pace lines. */
export interface GovernorVerdictDoc {
  tick_ts?: string | null;
  lane_chains?: Record<
    string,
    | {
        binding_wallet?: string | null;
        chain?: string[] | null;
        even_pace_line_pct_per_hour?: number | null;
        measured_burn_pct_per_hour?: number | null;
        spendable?: number | null;
        target?: number | null;
        lanes_observed?: number | null;
      }
    | undefined
  >;
}

/* ----------------------------------------------------------------------- */
/* Small safe accessors — published files are shaped by other services;    */
/* the feed degrades to null + basis instead of throwing on a surprise.    */
/* ----------------------------------------------------------------------- */

export function asNum(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function asStr(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

export function asBool(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

/** Epoch SECONDS -> ISO (the ration/cap-applier writers use seconds). */
export function epochSecToIso(value: unknown): string | null {
  const n = asNum(value);
  return n === null ? null : new Date(n * 1000).toISOString();
}

export function round2(value: number | null): number | null {
  return value === null ? null : Math.round(value * 100) / 100;
}
