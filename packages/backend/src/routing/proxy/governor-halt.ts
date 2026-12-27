import { readFileSync, statSync } from 'fs';
import type { WalletGateCallerContext } from './wallet-budget';

export type GovernedWalletName = 'openai' | 'alibaba' | 'minimax';

export interface GovernorHaltVerdict {
  halted: true;
  wallet: GovernedWalletName;
  reason: string;
}

const VOICE_PROTECTED_AGENTS = new Set(['kaanassistv1', 'kaanassistv2', 'atas-hermes']);
const DAILY_CAP_REASONS = new Set([
  'daily_quota_exhausted',
  'ration_daily_halt',
  'day-cap-reached',
  'daily-cap',
]);
const CACHE_TTL_MS = 1_000;
const GOVERNOR_MAX_AGE_SEC = 600;

let cache: {
  checkedAt: number;
  govDoc: Record<string, unknown> | null;
  govAgeSec: number | null;
  ovDoc: Record<string, unknown> | null;
} = {
  checkedAt: 0,
  govDoc: null,
  govAgeSec: null,
  ovDoc: null,
};

export function resetGovernorHaltCacheForTests(): void {
  cache = { checkedAt: 0, govDoc: null, govAgeSec: null, ovDoc: null };
}

export function normalizeGovernorWallet(provider: string | undefined): GovernedWalletName | null {
  const p = (provider ?? '').trim().toLowerCase();
  if (!p) return null;
  if (p === 'openai' || p.startsWith('openai-')) return 'openai';
  if (p === 'alibaba' || p === 'qwen' || p === 'dashscope' || p.includes('alibaba')) {
    return 'alibaba';
  }
  if (p.includes('minimax')) return 'minimax';
  return null;
}

function isOverrideActive(raw: unknown, nowMs: number, expiryIso?: unknown): boolean {
  if (raw === true) {
    if (typeof expiryIso === 'string' && expiryIso.length > 0) {
      const expMs = Date.parse(expiryIso);
      if (Number.isFinite(expMs) && expMs <= nowMs) return false;
    }
    return true;
  }
  if (!raw || typeof raw !== 'object') return false;
  const obj = raw as Record<string, unknown>;
  if (obj.active !== true && obj.enabled !== true) return false;
  const effectiveExp =
    typeof obj.expires_at === 'string' && obj.expires_at.length > 0 ? obj.expires_at : expiryIso;
  if (typeof effectiveExp === 'string' && effectiveExp.length > 0) {
    const expMs = Date.parse(effectiveExp);
    if (Number.isFinite(expMs) && expMs <= nowMs) return false;
  }
  return true;
}

function loadState(nowMs: number) {
  if (nowMs - cache.checkedAt < CACHE_TTL_MS) return cache;
  const govCandidates = [
    process.env.MANIFEST_WALLET_GOVERNOR_FILE ?? '/data/request-recordings/wallet-governor.json',
    '/opt/data/shared/state/wallet-governor.json',
  ];
  let govDoc: Record<string, unknown> | null = null;
  let govAgeSec: number | null = null;
  for (const p of govCandidates) {
    try {
      const st = statSync(p);
      const parsed = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        govDoc = parsed;
        const genEpoch =
          typeof parsed.generated_at_epoch === 'number' ? parsed.generated_at_epoch * 1000 : NaN;
        const refMs = Number.isFinite(genEpoch) ? genEpoch : st.mtimeMs;
        govAgeSec = Math.max(0, (nowMs - refMs) / 1000);
        break;
      }
    } catch {
      // ignore missing governor state (unit tests / self-hosted installs)
    }
  }

  const ovCandidates = [
    process.env.MANIFEST_COCKPIT_OVERRIDES_FILE ??
      '/data/request-recordings/cockpit-overrides-v2.json',
    '/opt/data/shared/state/cockpit-overrides-v2.json',
  ];
  let ovDoc: Record<string, unknown> | null = null;
  for (const p of ovCandidates) {
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        ovDoc = parsed;
        break;
      }
    } catch {
      // ignore missing overrides file
    }
  }

  cache = { checkedAt: nowMs, govDoc, govAgeSec, ovDoc };
  return cache;
}

/**
 * Real-time Governor daily-cap & hard-park check inside `mnfs-app` so:
 * 1. Multi-hop tiers (`[openai, alibaba]`) skip halted OpenAI with zero upstream calls
 *    and fail over cleanly to Alibaba (`qwen3.8-max` / `qwen3.8-flash`).
 * 2. Single-hop / untiered OpenAI requests reject deterministically when OpenAI is halted.
 * 3. Toggling `Quick-burn today (exempt_daily_quota)` or `Release today's reserve` in the
 *    Wallet Console takes effect in 0ms via `cockpit-overrides-v2.json`.
 */
export function checkGovernorWalletHalt(
  provider: string | undefined,
  caller?: WalletGateCallerContext,
  nowMs: number = Date.now(),
): GovernorHaltVerdict | null {
  const wallet = normalizeGovernorWallet(provider);
  if (!wallet) return null;

  const agentLower = (caller?.agentName ?? '').trim().toLowerCase();
  if (agentLower && VOICE_PROTECTED_AGENTS.has(agentLower)) {
    return null;
  }

  const { govDoc, govAgeSec, ovDoc } = loadState(nowMs);
  if (!govDoc || govAgeSec === null || govAgeSec > GOVERNOR_MAX_AGE_SEC) {
    return null;
  }

  const wallets = (govDoc.wallets ?? {}) as Record<string, unknown>;
  const entry = (wallets[wallet] ?? null) as Record<string, unknown> | null;
  if (!entry || typeof entry !== 'object') return null;

  const activeMap = ((ovDoc?.active_overrides as Record<string, unknown> | undefined) ??
    ovDoc ??
    {}) as Record<string, unknown>;
  const walletOv = (activeMap[wallet] ?? activeMap[`w-${wallet}`] ?? null) as Record<
    string,
    unknown
  > | null;
  const expMap = (ovDoc?.switch_expiries ?? {}) as Record<string, unknown>;
  const walletExpiries = (expMap[wallet] ?? expMap[`w-${wallet}`] ?? null) as Record<
    string,
    unknown
  > | null;
  const exemptDaily = isOverrideActive(
    walletOv?.exempt_daily_quota,
    nowMs,
    walletExpiries?.exempt_daily_quota,
  );
  const releaseReserve = isOverrideActive(
    walletOv?.release_reserve,
    nowMs,
    walletExpiries?.release_reserve,
  );

  const rawHalt =
    entry.halt === true || entry.allow === false || String(entry.status ?? '') === 'hard_park';
  const reason = String(entry.reason ?? 'governor_halted');
  const weeklyPct =
    typeof entry.weekly_pct_left === 'number'
      ? entry.weekly_pct_left
      : typeof entry.pct_left === 'number'
        ? entry.pct_left
        : 100;
  const daily = (entry.daily ?? null) as Record<string, unknown> | null;

  if (rawHalt) {
    if (exemptDaily && DAILY_CAP_REASONS.has(reason)) {
      const safetyFloor = wallet === 'openai' ? 4.5 : 0.0;
      if (weeklyPct > safetyFloor) return null;
    }
    if (
      releaseReserve &&
      DAILY_CAP_REASONS.has(reason) &&
      typeof daily?.reserve_locked_pct === 'number' &&
      daily.reserve_locked_pct > 0
    ) {
      const used = typeof daily.today_used_pct === 'number' ? daily.today_used_pct : 0;
      const alloc = typeof daily.today_allocation_pct === 'number' ? daily.today_allocation_pct : 0;
      if (used < alloc + daily.reserve_locked_pct) return null;
    }
    return { halted: true, wallet, reason };
  }

  // 0ms re-lock when Quick-burn today (`exempt_daily_quota`) is turned OFF before the next 2m cron tick
  if (!exemptDaily && reason === 'exempt_daily_quota' && daily) {
    const base = typeof daily.base_pct === 'number' ? daily.base_pct : 0;
    const rollover = typeof daily.rollover_pct === 'number' ? daily.rollover_pct : 0;
    const unlocked =
      releaseReserve && typeof daily.reserve_unlocked_pct === 'number'
        ? daily.reserve_unlocked_pct
        : 0;
    const capWithoutExempt = base + rollover + unlocked;
    const used = typeof daily.today_used_pct === 'number' ? daily.today_used_pct : 0;
    if (capWithoutExempt > 0 && used >= capWithoutExempt) {
      return { halted: true, wallet, reason: 'daily_quota_exhausted' };
    }
  }

  return null;
}
