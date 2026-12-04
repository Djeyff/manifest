import { ZaiQuotaLabelSnapshot } from './zai-quota-monitor';

/**
 * RET-936: Alibaba (Model Studio) monthly credit-pool mirror.
 *
 * The gateway holds NO Alibaba credential. The control-room credits reader
 * (`ret936_alibaba_credits.py`, shared/bin) owns the console read / estimate
 * math and lands ONE JSON state file on the shared PVC; this module parses
 * that file and maps it onto the per-label quota feed so ALIBABA renders in
 * `/api/v1/zai-quota`, `quota.txt` and `quota-resets.txt` exactly like the
 * polled z.ai / MiniMax labels (same field names, same provenance contract).
 *
 * File contract (the reader's output, card schema verbatim):
 *   { label: 'ALIBABA', pct_left, credits_left, credits_total, used_today,
 *     reset_at, source: 'console'|'estimate', stale, read_at, error }
 *
 * Mapping rules (the feed carries monthly truth on the weekly gauge):
 *   - five-hour gauge stays null (no 5-hour limit on the token plan);
 *   - weekly gauge = pct_left, weekly reset = reset_at (monthly reset);
 *   - `subscription_status` says which side produced the number
 *     ('console' -> active, 'estimate' -> estimate);
 *   - a stale or errored state keeps its last numbers but sets `error`,
 *     so the admission mirror applies nothing from it (staleness honesty).
 *
 * This module is deliberately pure (no Nest, no fs) so the file parser is
 * unit-testable without a filesystem or the reader running.
 */

/** Feed provenance for the file-fed ALIBABA label (RET-936). */
export const ALIBABA_QUOTA_SOURCE = 'alibaba-credits-file';

/** One label the credits file may feed (fixed; never label-drifted). */
export const ALIBABA_LABEL = 'ALIBABA';

/**
 * A state older than this is served with the stale error class even when the
 * file itself says stale:false — covers the refresh job dying without
 * anyone rewriting the file (RET-936: staleness is judged at serve time).
 */
export const ALIBABA_STALE_MS = 30 * 60 * 1000;

/** Plan tier of the Alibaba Personal Pro token plan (documented, RET-936). */
export const ALIBABA_PLAN_LEVEL = 'personal-pro';

/** One parsed credits-file state, independent of how it reached us. */
export interface AlibabaCreditsFileState {
  label: string;
  /** % of the monthly pool still available (0-100); null while unknown. */
  pct_left: number | null;
  /** Credits still in the pool; null while unknown. */
  credits_left: number | null;
  /** Monthly pool size in credits; null while unknown. */
  credits_total: number | null;
  /** Credits consumed today (owner clock); null while unknown. */
  used_today: number | null;
  /** ISO instant the monthly pool resets; null while unknown. */
  reset_at: string | null;
  /** Which side produced the numbers: 'console' (real read) or 'estimate'. */
  source: 'console' | 'estimate';
  /** True when the last good read is older than 30 minutes. */
  stale: boolean;
  /** ISO instant the reader last landed a good read. */
  read_at: string;
  /** Last read error name (class only), or null on a fresh read. */
  error: string | null;
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

function toIsoOrNull(value: unknown): string | null {
  if (typeof value === 'string') {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Console payloads carry epoch milliseconds; the reader normally
    // normalizes, but a drifted file still deserves an honest ISO stamp.
    return new Date(value).toISOString();
  }
  return null;
}

/**
 * Parse the credits-file text into a validated state. Returns null when the
 * file is unusable (not JSON, wrong label, out-of-range gauge, unknown
 * source, bad timestamps) — callers turn null into a carry-forward with the
 * `credits_file_invalid` error class, never into fabricated zeros.
 */
export function parseAlibabaCreditsFile(text: string): AlibabaCreditsFileState | null {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const raw = payload as Record<string, unknown>;

  if (raw['label'] !== ALIBABA_LABEL) return null;

  const source = raw['source'];
  if (source !== 'console' && source !== 'estimate') return null;

  const stale = raw['stale'];
  if (typeof stale !== 'boolean') return null;

  const pct = toFiniteNumber(raw['pct_left']);
  if (raw['pct_left'] !== null && (pct === null || pct < 0 || pct > 100)) return null;

  const error = raw['error'];
  if (error !== null && typeof error !== 'string') return null;

  const readAt = toIsoOrNull(raw['read_at']);
  if (readAt === null) return null;

  const resetAt = raw['reset_at'] === null ? null : toIsoOrNull(raw['reset_at']);

  const creditsLeft = toFiniteNumber(raw['credits_left']);
  const creditsTotal = toFiniteNumber(raw['credits_total']);
  const usedToday = toFiniteNumber(raw['used_today']);
  if (raw['credits_left'] !== null && (creditsLeft === null || creditsLeft < 0)) return null;
  if (raw['credits_total'] !== null && (creditsTotal === null || creditsTotal < 0)) return null;
  if (raw['used_today'] !== null && (usedToday === null || usedToday < 0)) return null;

  return {
    label: ALIBABA_LABEL,
    pct_left: pct,
    credits_left: creditsLeft,
    credits_total: creditsTotal,
    used_today: usedToday,
    reset_at: resetAt,
    source,
    stale,
    read_at: readAt,
    error: typeof error === 'string' ? error : null,
  };
}

/**
 * Map one validated credits state onto the public per-label row. `nowIso`
 * stamps the poll ATTEMPT (the read happened at the state's own `read_at`);
 * a stale state surfaces an error so downstream mirrors treat its numbers as
 * provenance only, never as fresh gauges.
 */
export function toLabelSnapshot(
  state: AlibabaCreditsFileState,
  nowIso: string,
): ZaiQuotaLabelSnapshot {
  const ageMs = Date.parse(nowIso) - Date.parse(state.read_at);
  const servedStale =
    state.stale || !Number.isFinite(ageMs) || ageMs > ALIBABA_STALE_MS;
  return {
    label: ALIBABA_LABEL,
    five_h_pct_left: null,
    weekly_pct_left: state.pct_left,
    five_h_reset_at: null,
    weekly_reset_at: state.reset_at,
    plan_level: ALIBABA_PLAN_LEVEL,
    subscription_status: state.source === 'console' ? 'active' : 'estimate',
    seen_at: state.read_at,
    polled_at: nowIso,
    source: ALIBABA_QUOTA_SOURCE,
    error: state.error ?? (servedStale ? 'stale_credits_file' : null),
  };
}
