/**
 * Live OpenAI ChatGPT/Codex subscription quota truth (RET-1243).
 *
 * Zero-LLM source: `GET {base}/backend-api/wham/usage` with the subscription
 * connection's OAuth bearer token (decrypted `{ t, r, e }` blob).
 *
 * The payload carries `plan_type` and `rate_limit.{primary_window, secondary_window}`,
 * each with `used_percent`, `limit_window_seconds`, and `reset_at` (epoch seconds).
 * Windows are classified by `limit_window_seconds` rather than slot position so BOTH:
 *   - Plus / Team / Codex (5h primary + 7d secondary) -> both five_h & weekly populated
 *   - Pro $100 (7d weekly only, no 5h window) -> weekly populated, five_h = null (VALID)
 * parse deterministically with zero shape guesswork.
 *
 * Pure module (no Nest, no fetch, no crypto) for unit-testability.
 */

export const OPENAI_QUOTA_BASE_DEFAULT = 'https://chatgpt.com';
export const OPENAI_QUOTA_PATH = '/backend-api/wham/usage';
export const OPENAI_QUOTA_SOURCE = 'openai-wham-usage';

/** Windows shorter than 24h (e.g. 18_000s = 5h) map to the rolling 5h gauge. */
const FIVE_H_WINDOW_MAX_SEC = 86_400;
/** Windows >= 5 days (e.g. 604_800s = 7d) map to the rolling weekly gauge. */
const WEEKLY_WINDOW_MIN_SEC = 432_000;

export interface ParsedOpenaiSubscriptionBlob {
  accessToken: string;
  expiresAtMs: number | null;
}

export interface ParsedOpenaiQuota {
  five_h_pct_left: number | null;
  weekly_pct_left: number | null;
  five_h_reset_at: string | null;
  weekly_reset_at: string | null;
  plan_level: string | null;
  subscription_status: string | null;
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function clampPct(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value * 100) / 100));
}

function resetAtFromSeconds(value: unknown): string | null {
  const sec = toFiniteNumber(value);
  if (sec === null || sec <= 0) return null;
  // Guard against epoch-ms accidentally passed as seconds.
  const ms = sec > 1e12 ? sec : sec * 1000;
  return new Date(ms).toISOString();
}

/**
 * Parse a decrypted OpenAI subscription OAuth blob (`{ t, r, e }` or
 * `{ access_token, ... }`). Never throws; returns null on malformed input.
 */
export function parseOpenaiSubscriptionBlob(plaintext: string): ParsedOpenaiSubscriptionBlob | null {
  const trimmed = plaintext.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith('{')) {
    return { accessToken: trimmed, expiresAtMs: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  const rawToken = rec['t'] ?? rec['access_token'] ?? rec['accessToken'];
  if (typeof rawToken !== 'string' || rawToken.trim() === '') return null;
  const exp = toFiniteNumber(rec['e'] ?? rec['expires_at'] ?? rec['expiresAt']);
  return {
    accessToken: rawToken.trim(),
    expiresAtMs: exp,
  };
}

/**
 * Parse `GET https://chatgpt.com/backend-api/wham/usage` response JSON.
 * Pure & defensive: returns null gauges for missing/unshaped fields.
 */
export function parseOpenaiWhamUsagePayload(payload: unknown): ParsedOpenaiQuota {
  const empty: ParsedOpenaiQuota = {
    five_h_pct_left: null,
    weekly_pct_left: null,
    five_h_reset_at: null,
    weekly_reset_at: null,
    plan_level: null,
    subscription_status: null,
  };
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return empty;
  }
  const root = payload as Record<string, unknown>;
  const planLevel =
    typeof root['plan_type'] === 'string' && root['plan_type'].trim() !== ''
      ? root['plan_type'].trim().toLowerCase()
      : null;

  const rateLimit = root['rate_limit'];
  if (!rateLimit || typeof rateLimit !== 'object' || Array.isArray(rateLimit)) {
    return { ...empty, plan_level: planLevel };
  }
  const rl = rateLimit as Record<string, unknown>;
  const allowed = rl['allowed'];
  const limitReached = rl['limit_reached'];
  let subscriptionStatus: string | null = null;
  if (allowed === true && limitReached !== true) {
    subscriptionStatus = 'active';
  } else if (allowed === false || limitReached === true) {
    subscriptionStatus = 'limited';
  }

  let fiveHPctLeft: number | null = null;
  let fiveHResetAt: string | null = null;
  let weeklyPctLeft: number | null = null;
  let weeklyResetAt: string | null = null;

  const windows = [rl['primary_window'], rl['secondary_window']];
  for (const win of windows) {
    if (!win || typeof win !== 'object' || Array.isArray(win)) continue;
    const w = win as Record<string, unknown>;
    const usedPct = toFiniteNumber(w['used_percent']);
    const windowSec = toFiniteNumber(w['limit_window_seconds']);
    const resetIso = resetAtFromSeconds(w['reset_at']);
    if (usedPct === null) continue;
    const pctLeft = clampPct(100 - usedPct);

    if (windowSec !== null && windowSec >= WEEKLY_WINDOW_MIN_SEC) {
      weeklyPctLeft = pctLeft;
      weeklyResetAt = resetIso;
    } else if (windowSec !== null && windowSec > 0 && windowSec < FIVE_H_WINDOW_MAX_SEC) {
      fiveHPctLeft = pctLeft;
      fiveHResetAt = resetIso;
    } else if (fiveHPctLeft === null && win === rl['primary_window']) {
      fiveHPctLeft = pctLeft;
      fiveHResetAt = resetIso;
    } else if (weeklyPctLeft === null && win === rl['secondary_window']) {
      weeklyPctLeft = pctLeft;
      weeklyResetAt = resetIso;
    }
  }

  return {
    five_h_pct_left: fiveHPctLeft,
    weekly_pct_left: weeklyPctLeft,
    five_h_reset_at: fiveHResetAt,
    weekly_reset_at: weeklyResetAt,
    plan_level: planLevel,
    subscription_status: subscriptionStatus,
  };
}

/**
 * True when at least one window (5h OR weekly) parsed cleanly.
 * Pro $100 plans omit the 5h window and report weekly only — that is VALID.
 */
export function openaiQuotaWindowParsed(parsed: ParsedOpenaiQuota): boolean {
  return parsed.five_h_pct_left !== null || parsed.weekly_pct_left !== null;
}
