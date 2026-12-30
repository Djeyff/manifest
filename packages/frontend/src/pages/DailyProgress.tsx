import { For, Show, createResource, createSignal, onCleanup, onMount } from 'solid-js';
import { Title } from '@solidjs/meta';
import { getWalletConsoleAccess } from '../services/api/wallet-console';
import {
  getPublicQuota,
  type PublicQuotaFeed,
  type PublicQuotaWalletV2,
} from '../services/api/public-quota';
import {
  fetchWalletOverrides,
  setWalletOverride,
  type WalletOverridesGroup,
  type WalletOverridesListResult,
} from '../services/api/wallet-settings';
import { Callout } from '../components/wallet-console/Console';

/**
 * Daily progress (`/wallets/progress`) — Retena Quota App style.
 *
 * Single source of truth: reads `/quota.json` (`wallets_v2`) so the web
 * progress page and the Retena Quota Android app always show the exact same
 * active wallets, day %, reserve cushion bars, and daily vs weekly/monthly
 * reset clocks in owner timezone (`America/Santo_Domingo`).
 */

const REFRESH_MS = 30_000;
const OWNER_TZ = 'America/Santo_Domingo';

const ACTIVE_ORDER = ['OPENAI', 'ALIBABA', 'GEMINI'] as const;
const RETIRED_WALLETS = new Set([
  'MAIN',
  'MM',
  'BACKUP',
  'RCR',
  'CCR',
  'RCR MM',
  'CCR MM',
  'RCR BACKUP',
  'CCR BACKUP',
]);

type HeroMeasure = 'left_today' | 'left_overall';
type PaletteKey = 'openai' | 'alibaba' | 'gemini' | 'neutral';
type ChipTone = 'ok' | 'warn' | 'err' | 'muted';

function clampPct(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, v));
}

function walletOrderIndex(name: string): number {
  const upper = name.trim().toUpperCase();
  const idx = ACTIVE_ORDER.indexOf(upper as (typeof ACTIVE_ORDER)[number]);
  return idx < 0 ? ACTIVE_ORDER.length : idx;
}

function paletteOf(card: PublicQuotaWalletV2): PaletteKey {
  const upper = card.name.trim().toUpperCase();
  if (upper === 'OPENAI' || upper === 'CODEX') return 'openai';
  if (upper === 'ALIBABA') return 'alibaba';
  if (upper === 'GEMINI' || upper === 'ANTIGRAVITY') return 'gemini';
  return 'neutral';
}

function isMonthly(card: PublicQuotaWalletV2): boolean {
  return card.name.trim().toUpperCase() === 'ALIBABA';
}

function periodTitle(card: PublicQuotaWalletV2): string {
  return isMonthly(card) ? 'Month' : 'Week';
}

function periodWord(card: PublicQuotaWalletV2): string {
  return isMonthly(card) ? 'month' : 'week';
}

function fmtClock(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Intl.DateTimeFormat('en-US', {
    timeZone: OWNER_TZ,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(new Date(ms));
}

function fmtDayDateClock(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const dayDate = new Intl.DateTimeFormat('en-US', {
    timeZone: OWNER_TZ,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  }).format(d);
  const clock = fmtClock(iso);
  return clock ? `${dayDate} · ${clock}` : dayDate;
}

function fmtRelativeDelta(iso: string | null | undefined, nowMs: number): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const diffMs = ms - nowMs;
  if (diffMs < 60_000) return null;
  const totalMin = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return hours > 0 ? `in ${days}d ${hours}h` : `in ${days}d`;
  if (hours > 0) return mins > 0 ? `in ${hours}h ${mins}m` : `in ${hours}h`;
  return `in ${mins}m`;
}

function fmtTodayReset(iso: string | null | undefined, nowMs: number): string | null {
  const clock = fmtClock(iso);
  if (!clock) return null;
  const rel = fmtRelativeDelta(iso, nowMs);
  return rel ? `${clock} (${rel})` : clock;
}

function fmtPeriodReset(iso: string | null | undefined, nowMs: number): string | null {
  const base = fmtDayDateClock(iso);
  if (!base) return null;
  const rel = fmtRelativeDelta(iso, nowMs);
  return rel ? `${base} (${rel})` : base;
}

function cycleDayBadge(card: PublicQuotaWalletV2, nowMs: number): string | null {
  if (!card.weekly_resets_at) return null;
  const resetMs = Date.parse(card.weekly_resets_at);
  if (!Number.isFinite(resetMs) || resetMs <= nowMs) return null;
  const cycleDays = isMonthly(card) ? 30 : 7;
  const futureDays = Math.min(
    cycleDays - 1,
    Math.max(0, Math.floor((resetMs - nowMs) / 86_400_000)),
  );
  const dayNum = cycleDays - futureDays;
  return `Day ${dayNum}/${cycleDays}`;
}

function leftTodayPctOf(card: PublicQuotaWalletV2): number | null {
  if (typeof card.left_today_pct === 'number' && Number.isFinite(card.left_today_pct)) {
    return clampPct(card.left_today_pct);
  }
  const alloc = card.today_allocation ?? card.allowed_today_pct;
  const used = card.today_used ?? card.used_today_pct;
  if (typeof alloc === 'number' && alloc > 0 && typeof used === 'number') {
    const left = card.today_left ?? Math.max(0, alloc - used);
    return clampPct((left / alloc) * 100);
  }
  return null;
}

function leftOverallPctOf(card: PublicQuotaWalletV2): number | null {
  const raw = card.left_overall_pct ?? card.weekly_pct_left;
  return typeof raw === 'number' && Number.isFinite(raw) ? clampPct(raw) : null;
}

function reserveBarInfo(
  card: PublicQuotaWalletV2,
): { sharePct: number; unlocked: boolean; amount: number } | null {
  const alloc = card.today_allocation ?? card.allowed_today_pct;
  const locked =
    typeof card.reserve_locked === 'number' && card.reserve_locked > 0 ? card.reserve_locked : null;
  if (locked !== null) {
    const denom =
      typeof alloc === 'number' && alloc > 0
        ? alloc
        : typeof card.base_pct === 'number' && card.base_pct > 0
          ? card.base_pct + locked
          : null;
    if (!denom) return null;
    return { sharePct: clampPct((locked / denom) * 100), unlocked: false, amount: locked };
  }
  const unlockedAmt =
    typeof card.reserve_unlockable === 'number' && card.reserve_unlockable > 0
      ? card.reserve_unlockable
      : typeof card.reserve_today_pct === 'number' && card.reserve_today_pct > 0
        ? card.reserve_today_pct
        : null;
  if (unlockedAmt !== null) {
    const denom =
      typeof alloc === 'number' && alloc > 0
        ? alloc
        : typeof card.base_pct === 'number' && card.base_pct > 0
          ? card.base_pct + unlockedAmt
          : null;
    if (!denom) return null;
    return { sharePct: clampPct((unlockedAmt / denom) * 100), unlocked: true, amount: unlockedAmt };
  }
  return null;
}

function paceGearChipOf(
  card: PublicQuotaWalletV2,
): { label: string; tone: ChipTone; title: string } | null {
  const gear = card.pace_gear;
  if (!gear) return null;
  const label =
    gear === 'cruise' ? 'Pace: Cruise' : gear === 'conserve' ? 'Pace: Conserve' : 'Pace: Normal';
  const tone: ChipTone = gear === 'cruise' ? 'ok' : gear === 'conserve' ? 'warn' : 'muted';
  const exp =
    typeof card.expected_left_pct === 'number' ? `${card.expected_left_pct.toFixed(1)}%` : '—';
  const margin =
    typeof card.margin_pct === 'number'
      ? `${card.margin_pct >= 0 ? '+' : ''}${card.margin_pct.toFixed(1)}%`
      : '—';
  return {
    label,
    tone,
    title: `Independent wallet pace · Expected ${exp} left · Margin ${margin}`,
  };
}

function stateChipOf(card: PublicQuotaWalletV2): { label: string; tone: ChipTone; grey: boolean } {
  const code = (card.state_code ?? card.state ?? '').toLowerCase();
  if (card.error && card.error !== 'stale_reading') {
    return { label: 'Error', tone: 'err', grey: true };
  }
  if (code === 'halted') return { label: 'Halted', tone: 'muted', grey: true };
  if (code === 'parked' || card.parked) {
    return { label: 'Parked by governor', tone: 'warn', grey: true };
  }
  if (card.stale) return { label: 'Stale', tone: 'warn', grey: isMonthly(card) };
  if (card.name.toUpperCase() === 'GEMINI') return { label: 'Estimate', tone: 'warn', grey: false };
  if (card.pace === 'FAST') return { label: 'Fast', tone: 'warn', grey: false };
  if (card.pace === 'SLOW') return { label: 'Slow', tone: 'warn', grey: false };
  if (card.pace === 'ON_PACE') return { label: 'On pace', tone: 'ok', grey: false };
  return { label: 'Working', tone: 'ok', grey: false };
}

function unitLineOf(card: PublicQuotaWalletV2, heroMeasure: HeroMeasure): string | null {
  if (heroMeasure === 'left_today') {
    const alloc = card.today_allocation ?? card.allowed_today_pct;
    const left =
      card.today_left ??
      (alloc !== null && card.today_used !== null && card.today_used !== undefined
        ? Math.max(0, alloc - card.today_used)
        : null);
    if (typeof alloc === 'number' && alloc > 0 && typeof left === 'number') {
      const baseStr = `${left.toFixed(1)}% of ${alloc.toFixed(1)}% today's allowance`;
      const parts: string[] = [baseStr];
      if (
        typeof card.rollover_pct === 'number' &&
        card.rollover_pct > 0.05 &&
        typeof card.base_pct === 'number'
      ) {
        parts.push(`base ${card.base_pct.toFixed(1)}% + rollover ${card.rollover_pct.toFixed(1)}%`);
      }
      if (card.name.toUpperCase() === 'GEMINI' && card.counter) {
        parts.push(`${card.counter.today} turns today · ${card.counter.week} / 7d`);
      }
      return parts.join(' · ');
    }
  }
  const overall = leftOverallPctOf(card);
  if (overall !== null) {
    const used = clampPct(100 - overall);
    return `${overall.toFixed(1)}% remaining · ${used.toFixed(1)}% used this ${periodWord(card)}`;
  }
  return null;
}

function reserveLineOf(
  card: PublicQuotaWalletV2,
  hasManualControl: boolean,
): { text: string; unlocked: boolean } | null {
  if (typeof card.reserve_locked === 'number' && card.reserve_locked > 0) {
    const leftToday = leftTodayPctOf(card);
    const prefix = leftToday !== null && leftToday <= 0 ? "Today's base used · " : '';
    const suffix = hasManualControl ? '' : ' · ask to unlock';
    return {
      text: `${prefix}Reserve ${card.reserve_locked.toFixed(1)}% locked${suffix}`,
      unlocked: false,
    };
  }
  const unlocked =
    typeof card.reserve_unlockable === 'number' && card.reserve_unlockable > 0
      ? card.reserve_unlockable
      : typeof card.reserve_today_pct === 'number' && card.reserve_today_pct > 0
        ? card.reserve_today_pct
        : null;
  if (unlocked !== null) {
    return {
      text: `Reserve +${unlocked.toFixed(1)}% unlocked today`,
      unlocked: true,
    };
  }
  return null;
}

function matchOverrideGroup(
  card: PublicQuotaWalletV2,
  groups: WalletOverridesGroup[],
): WalletOverridesGroup | null {
  const upper = card.name.trim().toUpperCase();
  const needles =
    upper === 'OPENAI' || upper === 'CODEX'
      ? ['openai', 'codex']
      : upper === 'ALIBABA'
        ? ['alibaba', 'qwen']
        : upper === 'GEMINI' || upper === 'ANTIGRAVITY'
          ? ['gemini', 'antigravity']
          : [upper.toLowerCase()];
  return (
    groups.find((g) => {
      const hay = `${g.wallet_id} ${g.wallet_name}`.toLowerCase();
      return needles.some((n) => hay.includes(n));
    }) ?? null
  );
}

function shortTabName(card: PublicQuotaWalletV2): string {
  const upper = card.name.trim().toUpperCase();
  if (upper === 'OPENAI') return 'CODEX';
  if (upper === 'ALIBABA') return 'ALIBABA';
  if (upper === 'GEMINI') return 'GEMINI';
  return upper;
}

export default function DailyProgress() {
  const [access] = createResource(getWalletConsoleAccess);
  const [feed, { refetch }] = createResource(
    () => access()?.owner === true,
    async (): Promise<PublicQuotaFeed> => getPublicQuota(),
  );
  const [overrides, { refetch: refetchOverrides }] = createResource(
    () => access()?.owner === true,
    async (): Promise<WalletOverridesListResult | null> => {
      try {
        return await fetchWalletOverrides();
      } catch {
        return null;
      }
    },
  );
  const [walletFilter, setWalletFilter] = createSignal<string>('all');
  const [heroMeasure, setHeroMeasure] = createSignal<HeroMeasure>('left_today');
  const [nowMs, setNowMs] = createSignal<number>(Date.now());
  const [error, setError] = createSignal<string | null>(null);
  const [notice, setNotice] = createSignal<string | null>(null);
  const [busyWalletId, setBusyWalletId] = createSignal<string | null>(null);
  const [refreshing, setRefreshing] = createSignal(false);

  const refresh = async (manual = false) => {
    if (manual) setRefreshing(true);
    try {
      setNowMs(Date.now());
      await Promise.all([refetch(), refetchOverrides()]);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not refresh quota feed.');
    } finally {
      if (manual) setRefreshing(false);
    }
  };

  const ensureFutureResetIso = (card: PublicQuotaWalletV2): string => {
    const raw = card.day_resets_at ?? card.unlocks_at ?? null;
    const ms = raw ? Date.parse(raw) : NaN;
    if (Number.isFinite(ms) && ms > Date.now() + 60_000) {
      return new Date(ms).toISOString();
    }
    // Fallback strictly in the future: next 16:00Z (Alibaba) or +24h
    const now = new Date();
    const upper = card.name.trim().toUpperCase();
    const hourUtc = upper === 'ALIBABA' ? 16 : 22;
    const minUtc = upper === 'ALIBABA' ? 0 : 49;
    let cand = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      hourUtc,
      minUtc,
      0,
      0,
    );
    if (cand <= Date.now() + 60_000) cand += 86_400_000;
    return new Date(cand).toISOString();
  };

  const toggleReserveRelease = async (
    card: PublicQuotaWalletV2,
    group: WalletOverridesGroup,
    nextEnabled: boolean,
  ) => {
    setBusyWalletId(group.wallet_id);
    setError(null);
    try {
      const expiresAt = nextEnabled ? ensureFutureResetIso(card) : null;
      await setWalletOverride(group.wallet_id, 'release_reserve', {
        enabled: nextEnabled,
        expiry_mode: nextEnabled ? 'until_timestamp' : 'manual',
        expires_at: expiresAt,
        reason: nextEnabled
          ? 'Manual reserve release from Daily Progress'
          : 'Manual reserve re-lock from Daily Progress',
      });
      await Promise.all([refetchOverrides(), refetch()]);
      const name = card.display_name ?? card.name;
      setNotice(nextEnabled ? `${name}: today's reserve released.` : `${name}: reserve re-locked.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update reserve release.');
    } finally {
      setBusyWalletId(null);
    }
  };

  const toggleQuickBurn = async (
    card: PublicQuotaWalletV2,
    group: WalletOverridesGroup,
    nextEnabled: boolean,
    mode: 'until_daily_reset' | 'until_weekly_reset' = 'until_daily_reset',
  ) => {
    setBusyWalletId(group.wallet_id);
    setError(null);
    try {
      const expiresAt = nextEnabled
        ? mode === 'until_weekly_reset' &&
          card.weekly_resets_at &&
          Date.parse(card.weekly_resets_at) > Date.now() + 60_000
          ? card.weekly_resets_at
          : ensureFutureResetIso(card)
        : null;
      await setWalletOverride(group.wallet_id, 'exempt_daily_quota', {
        enabled: nextEnabled,
        expiry_mode: nextEnabled ? mode : 'manual',
        expires_at: expiresAt,
        reason: nextEnabled
          ? `Quick-burn daily cap exempt (${mode}) from Daily Progress`
          : 'Restored daily cap from Daily Progress',
      });
      await Promise.all([refetchOverrides(), refetch()]);
      const name = card.display_name ?? card.name;
      setNotice(
        nextEnabled
          ? `${name}: daily cap exempted (quick-burn active).`
          : `${name}: daily cap restored.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update daily cap exemption.');
    } finally {
      setBusyWalletId(null);
    }
  };

  const toggleBypassPeakHours = async (
    card: PublicQuotaWalletV2,
    group: WalletOverridesGroup,
    nextEnabled: boolean,
  ) => {
    setBusyWalletId(group.wallet_id);
    setError(null);
    try {
      const expiresAt = nextEnabled ? ensureFutureResetIso(card) : null;
      await setWalletOverride(group.wallet_id, 'bypass_peak_hours', {
        enabled: nextEnabled,
        expiry_mode: nextEnabled ? 'until_daily_reset' : 'manual',
        expires_at: expiresAt,
        reason: nextEnabled
          ? 'Bypass peak hours (20:00–10:00 AST) enabled from Daily Progress'
          : 'Restored peak hours window from Daily Progress',
      });
      await Promise.all([refetchOverrides(), refetch()]);
      const name = card.display_name ?? card.name;
      setNotice(
        nextEnabled
          ? `${name}: peak hours bypassed (24/7 volume routing active until daily reset).`
          : `${name}: peak hours window restored.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update peak hours bypass.');
    } finally {
      setBusyWalletId(null);
    }
  };

  const [fastCustomHour, setFastCustomHour] = createSignal<string>('22:00');
  const setPriorityFast = async (
    card: PublicQuotaWalletV2,
    group: WalletOverridesGroup,
    mode: 'off' | 'until_hour' | 'next_curfew' | 'until_daily_reset' | 'until_weekly_reset',
  ) => {
    setBusyWalletId(group.wallet_id);
    setError(null);
    try {
      if (mode === 'off') {
        await setWalletOverride(group.wallet_id, 'priority_fast_mode', {
          enabled: false,
          expiry_mode: 'manual',
          expires_at: null,
          reason: 'Priority Fast Mode turned OFF from Daily Progress',
        });
        await Promise.all([refetchOverrides(), refetch()]);
        setNotice('⚡ Priority Fast Mode turned OFF.');
        return;
      }
      let expiryMode:
        'next_curfew' | 'until_timestamp' | 'until_daily_reset' | 'until_weekly_reset' =
        mode === 'until_hour' ? 'until_timestamp' : mode;
      let expiresAt: string | null = null;
      if (mode === 'until_hour') {
        const [hhStr, mmStr] = (fastCustomHour() || '22:00').split(':');
        const hh = Math.max(0, Math.min(23, Number(hhStr) || 0));
        const mm = Math.max(0, Math.min(59, Number(mmStr) || 0));
        // Convert America/Santo_Domingo (UTC-4, no DST) HH:MM -> UTC
        const now = new Date();
        const sdqMs = now.getTime() - 4 * 3600_000;
        const sdq = new Date(sdqMs);
        let targetUtc = Date.UTC(
          sdq.getUTCFullYear(),
          sdq.getUTCMonth(),
          sdq.getUTCDate(),
          hh + 4,
          mm,
          0,
          0,
        );
        if (targetUtc <= Date.now() + 60_000) targetUtc += 86_400_000;
        expiresAt = new Date(targetUtc).toISOString();
      } else if (mode === 'until_daily_reset') {
        expiresAt = ensureFutureResetIso(card);
      } else if (mode === 'until_weekly_reset') {
        const wMs = card.weekly_resets_at ? Date.parse(card.weekly_resets_at) : NaN;
        expiresAt =
          Number.isFinite(wMs) && wMs > Date.now() + 60_000
            ? new Date(wMs).toISOString()
            : new Date(Date.now() + 7 * 86_400_000).toISOString();
      }
      await setWalletOverride(group.wallet_id, 'priority_fast_mode', {
        enabled: true,
        expiry_mode: expiryMode,
        expires_at: expiresAt,
        reason: `Whole-Factory Priority Fast Mode (${mode})`,
      });
      await Promise.all([refetchOverrides(), refetch()]);
      const refreshedGroup =
        (overrides()?.wallets ?? []).find((w) => w.wallet_id === group.wallet_id) ?? group;
      const refreshedCard =
        (feed()?.wallets_v2 ?? []).find(
          (c) => c.name.trim().toUpperCase() === card.name.trim().toUpperCase(),
        ) ?? card;
      const isOpenAi = refreshedCard.name.trim().toUpperCase() === 'OPENAI';
      const exemptOn = Boolean(refreshedGroup?.switches?.exempt_daily_quota?.enabled);
      const stateCode = (refreshedCard.state_code ?? refreshedCard.state ?? '').toLowerCase();
      const dailyCapped =
        (refreshedCard.today_left ?? 1) <= 0 ||
        stateCode === 'paused_governor' ||
        stateCode === 'parked';
      if (isOpenAi && !exemptOn && dailyCapped) {
        setNotice(
          `⚡ Priority Fast Mode ON (${mode.replace(/_/g, ' ')}) — Note: OpenAI daily cap is reached; enable Quick-Burn if you want OpenAI active before daily reset.`,
        );
      } else {
        setNotice(`⚡ Whole-Factory Priority Fast Mode ON (${mode.replace(/_/g, ' ')}).`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update Priority Fast Mode.');
    } finally {
      setBusyWalletId(null);
    }
  };

  let timer: ReturnType<typeof setInterval> | undefined;
  onMount(() => {
    timer = setInterval(() => void refresh(false), REFRESH_MS);
  });
  onCleanup(() => {
    if (timer) clearInterval(timer);
  });

  const activeCards = (): PublicQuotaWalletV2[] => {
    const raw = feed()?.wallets_v2 ?? [];
    return raw
      .filter((c) => c.published !== false && !RETIRED_WALLETS.has(c.name.trim().toUpperCase()))
      .sort(
        (a, b) =>
          walletOrderIndex(a.name) - walletOrderIndex(b.name) || a.name.localeCompare(b.name),
      );
  };

  const visibleCards = (): PublicQuotaWalletV2[] => {
    const all = activeCards();
    const filter = walletFilter();
    return filter === 'all' ? all : all.filter((c) => c.name.toUpperCase() === filter);
  };

  return (
    <>
      <Title>Daily progress · Manifest</Title>
      <Show when={access()?.owner === false}>
        <div class="wc-gate">
          <h1>Owner only</h1>
          <p class="wc-note">
            The wallet console is restricted to the tenant owner. Sign in as the owner to see wallet
            progress and reset clocks.
          </p>
        </div>
      </Show>

      <Show when={access()?.owner !== false}>
        <div class="wc-page-header">
          <div>
            <h1>Daily progress</h1>
            <div class="wc-breadcrumb">
              Bars show what you still have · full = in hand
              <Show when={feed()?.polled_at}>
                {' · '}updated {fmtClock(feed()!.polled_at)}
              </Show>
            </div>
          </div>

          <div class="wc-header-controls">
            <div class="wc-wallet-tabs" role="tablist" aria-label="Filter by wallet">
              <button
                class={`wc-wallet-tab${walletFilter() === 'all' ? ' wc-wallet-tab--active' : ''}`}
                role="tab"
                aria-selected={walletFilter() === 'all'}
                type="button"
                onClick={() => setWalletFilter('all')}
              >
                All
              </button>
              <For each={activeCards()}>
                {(card) => (
                  <button
                    class={`wc-wallet-tab${
                      walletFilter() === card.name.toUpperCase() ? ' wc-wallet-tab--active' : ''
                    }`}
                    role="tab"
                    aria-selected={walletFilter() === card.name.toUpperCase()}
                    type="button"
                    onClick={() => setWalletFilter(card.name.toUpperCase())}
                  >
                    {shortTabName(card)}
                  </button>
                )}
              </For>
            </div>

            <div class="wc-wallet-tabs" role="tablist" aria-label="Hero measure">
              <button
                class={`wc-wallet-tab${heroMeasure() === 'left_today' ? ' wc-wallet-tab--active' : ''}`}
                role="tab"
                aria-selected={heroMeasure() === 'left_today'}
                type="button"
                onClick={() => setHeroMeasure('left_today')}
              >
                Left today
              </button>
              <button
                class={`wc-wallet-tab${heroMeasure() === 'left_overall' ? ' wc-wallet-tab--active' : ''}`}
                role="tab"
                aria-selected={heroMeasure() === 'left_overall'}
                type="button"
                onClick={() => setHeroMeasure('left_overall')}
              >
                Left overall
              </button>
            </div>

            <button
              class="btn btn--outline"
              type="button"
              disabled={refreshing()}
              onClick={() => void refresh(true)}
            >
              {refreshing() ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>
        </div>

        <Show when={error()}>
          <Callout tone="danger">{error()!}</Callout>
        </Show>

        <Show when={notice()}>
          <Callout tone="info">{notice()!}</Callout>
        </Show>

        <Show
          when={feed()}
          fallback={
            <div class="wc-state" role="status">
              Loading daily progress…
            </div>
          }
        >
          {() => (
            <div class="dp-cards">
              <For
                each={visibleCards()}
                fallback={
                  <div class="wc-state" role="status">
                    No active wallets published yet.
                  </div>
                }
              >
                {(card) => {
                  const palette = () => paletteOf(card);
                  const chip = () => stateChipOf(card);
                  const todayPct = () => leftTodayPctOf(card);
                  const overallPct = () => leftOverallPctOf(card);
                  const wantToday = () => heroMeasure() === 'left_today';
                  const heroPct = () => {
                    const primary = wantToday() ? todayPct() : overallPct();
                    return primary ?? (wantToday() ? overallPct() : todayPct());
                  };
                  const heroIsFallback = () => {
                    const primary = wantToday() ? todayPct() : overallPct();
                    return primary === null && heroPct() !== null;
                  };
                  const stripPct = () => (wantToday() ? overallPct() : todayPct());
                  const reserve = () => reserveBarInfo(card);
                  const showReserveBand = () =>
                    wantToday() && !heroIsFallback() && reserve() !== null;

                  // Compute bar geometry matching QuotaLeftBarView.kt
                  const barSegments = () => {
                    const total = heroPct() ?? 0;
                    const res = showReserveBand() ? reserve() : null;
                    if (!res || res.sharePct <= 0) {
                      return { baseWidth: total, resLeft: 0, resWidth: 0, unlocked: false };
                    }
                    if (res.unlocked) {
                      const base = Math.max(0, total - res.sharePct);
                      return {
                        baseWidth: base,
                        resLeft: base,
                        resWidth: Math.max(0, total - base),
                        unlocked: true,
                      };
                    }
                    if (total + res.sharePct <= 100) {
                      return {
                        baseWidth: total,
                        resLeft: total,
                        resWidth: res.sharePct,
                        unlocked: false,
                      };
                    }
                    const base = Math.max(0, total - res.sharePct);
                    return {
                      baseWidth: base,
                      resLeft: base,
                      resWidth: Math.max(0, total - base),
                      unlocked: false,
                    };
                  };

                  const heroWords = () => {
                    if (wantToday() && !heroIsFallback()) return 'of today left';
                    if (!wantToday() && !heroIsFallback()) return `of the ${periodWord(card)} left`;
                    if (wantToday() && heroIsFallback()) return `of the ${periodWord(card)} left`;
                    return 'of today left';
                  };

                  const stripCaption = () => {
                    const sp = stripPct();
                    if (sp === null) return null;
                    if (wantToday()) {
                      const fiveH =
                        typeof card.five_h_used_pct === 'number'
                          ? `5h ${Math.round(clampPct(100 - card.five_h_used_pct))}% left · `
                          : '';
                      return `${fiveH}${periodTitle(card)} ${Math.round(sp)}% left`;
                    }
                    return `Today ${Math.round(sp)}% left`;
                  };

                  const todayReset = () =>
                    fmtTodayReset(card.day_resets_at ?? card.unlocks_at, nowMs());
                  const periodReset = () => fmtPeriodReset(card.weekly_resets_at, nowMs());
                  const dayBadge = () => cycleDayBadge(card, nowMs());
                  const overrideGroup = () => matchOverrideGroup(card, overrides()?.wallets ?? []);
                  const releaseSwitch = () => overrideGroup()?.switches?.release_reserve ?? null;
                  const releaseOverrideOn = () => Boolean(releaseSwitch()?.enabled);
                  const exemptSwitch = () => overrideGroup()?.switches?.exempt_daily_quota ?? null;
                  const exemptDailyOn = () => Boolean(exemptSwitch()?.enabled);
                  const bypassPeakSwitch = () =>
                    overrideGroup()?.switches?.bypass_peak_hours ?? null;
                  const bypassPeakOn = () => {
                    const sw = bypassPeakSwitch();
                    return sw ? Boolean(sw.enabled) : Boolean(card.bypass_peak_hours);
                  };
                  const fastSwitch = () => overrideGroup()?.switches?.priority_fast_mode ?? null;
                  const fastModeOn = () => Boolean(fastSwitch()?.enabled);
                  const fastBannerLabel = () => {
                    if (fastModeOn()) {
                      const clk = fmtClock(fastSwitch()?.expires_at);
                      return clk
                        ? `⚡ Priority Fast Mode ON · until ${clk}`
                        : '⚡ Priority Fast Mode ON';
                    }
                    const fp = feed()?.factory_priority_fast;
                    if (fp?.active) {
                      const clk = fmtClock(fp.expires_at);
                      return clk
                        ? `⚡ Priority Fast Mode ON · until ${clk}`
                        : '⚡ Priority Fast Mode ON';
                    }
                    if (card.plan_name?.includes('Priority Fast Mode ON')) {
                      return card.plan_name;
                    }
                    return null;
                  };
                  const cleanPlanName = () => {
                    if (!card.plan_name) return null;
                    if (card.plan_name.includes('Priority Fast Mode ON')) {
                      return 'ChatGPT Pro 100 / Codex';
                    }
                    return card.plan_name;
                  };
                  const isOpenAiCard = () => card.name.trim().toUpperCase() === 'OPENAI';
                  const isAlibabaCard = () => card.name.trim().toUpperCase() === 'ALIBABA';
                  const paceChip = () => paceGearChipOf(card);
                  const isQuickBurnCard = () => {
                    const u = card.name.trim().toUpperCase();
                    return u === 'OPENAI' || u === 'ALIBABA';
                  };
                  const resLine = () => reserveLineOf(card, Boolean(overrideGroup()));
                  const unitLine = () => unitLineOf(card, heroMeasure());

                  return (
                    <section
                      class={`dp-card dp-card--${chip().grey ? 'idle' : palette()}`}
                      data-wallet={card.name}
                      aria-label={`${card.display_name ?? card.name} progress`}
                    >
                      <div class="dp-card__stripe" aria-hidden="true" />
                      <div class="dp-card__body">
                        {/* Row 1: Title + Plan + Day badge + State chip */}
                        <header class="dp-card__head">
                          <div class="dp-card__title-group">
                            <h2 class="dp-card__title">{card.display_name ?? card.name}</h2>
                            <Show when={cleanPlanName()}>
                              <span class="dp-chip dp-chip--plan">{cleanPlanName()}</span>
                            </Show>
                            <Show when={isOpenAiCard() && fastBannerLabel()}>
                              <span class="dp-chip dp-chip--warn">{fastBannerLabel()}</span>
                            </Show>
                            <Show when={isAlibabaCard() && bypassPeakOn()}>
                              <span class="dp-chip dp-chip--warn">Peak hours bypassed (24/7)</span>
                            </Show>
                          </div>
                          <div class="dp-card__chips">
                            <Show when={paceChip()}>
                              {(pc) => (
                                <span class={`dp-chip dp-chip--${pc().tone}`} title={pc().title}>
                                  {pc().label}
                                </span>
                              )}
                            </Show>
                            <Show when={dayBadge()}>
                              <span class="dp-chip dp-chip--day">{dayBadge()}</span>
                            </Show>
                            <span class={`dp-chip dp-chip--${chip().tone}`}>{chip().label}</span>
                          </div>
                        </header>

                        {/* Row 2: Hero bar (12px, fills left->right with WHAT IS LEFT + reserve band) */}
                        <Show when={heroPct() !== null}>
                          <div
                            class="dp-bar dp-bar--hero"
                            role="img"
                            aria-label={`${card.display_name ?? card.name}: ${Math.round(heroPct()!)}% ${heroWords()}`}
                          >
                            <Show when={barSegments().baseWidth > 0}>
                              <div
                                class="dp-bar__fill"
                                style={{ width: `${barSegments().baseWidth}%` }}
                              />
                            </Show>
                            <Show when={barSegments().resWidth > 0}>
                              <div
                                class={`dp-bar__reserve ${
                                  barSegments().unlocked
                                    ? 'dp-bar__reserve--unlocked'
                                    : 'dp-bar__reserve--locked'
                                }`}
                                style={{
                                  left: `${barSegments().resLeft}%`,
                                  width: `${barSegments().resWidth}%`,
                                }}
                              />
                            </Show>
                          </div>
                        </Show>

                        {/* Row 3: Big Hero % + plain words */}
                        <div class="dp-hero-row">
                          <span class={`dp-hero-num dp-hero-num--${chip().tone}`}>
                            {heroPct() === null ? '—' : `${Math.round(heroPct()!)}%`}
                          </span>
                          <span class="dp-hero-words">{heroWords()}</span>
                        </div>

                        {/* Row 4: Concise unit detail */}
                        <Show when={unitLine()}>
                          <div class="dp-unit-line">{unitLine()}</div>
                        </Show>

                        {/* Row 5 + 6: Secondary strip (6px) + caption */}
                        <Show when={stripPct() !== null}>
                          <div
                            class="dp-bar dp-bar--strip"
                            role="img"
                            aria-label={stripCaption() ?? undefined}
                          >
                            <div class="dp-bar__fill" style={{ width: `${stripPct()!}%` }} />
                          </div>
                          <Show when={stripCaption()}>
                            <div class="dp-strip-caption">{stripCaption()}</div>
                          </Show>
                        </Show>

                        {/* Row 7: Reserve status + 1-click manual reserve release */}
                        <Show when={resLine() || overrideGroup()}>
                          <div class="dp-reserve-row">
                            <Show
                              when={resLine()}
                              fallback={
                                <span
                                  class={`dp-reserve-line ${
                                    releaseOverrideOn()
                                      ? 'dp-reserve-line--unlocked'
                                      : 'dp-reserve-line--muted'
                                  }`}
                                >
                                  {releaseOverrideOn()
                                    ? "Today's reserve released · syncing with governor"
                                    : 'Daily reserve locked by governor'}
                                </span>
                              }
                            >
                              {(rl) => (
                                <span
                                  class={`dp-reserve-line ${
                                    rl().unlocked
                                      ? 'dp-reserve-line--unlocked'
                                      : 'dp-reserve-line--locked'
                                  }`}
                                >
                                  {rl().text}
                                  <Show when={releaseOverrideOn() && !rl().unlocked}>
                                    {' · syncing…'}
                                  </Show>
                                </span>
                              )}
                            </Show>
                            <Show when={overrideGroup()}>
                              {(grp) => {
                                const isBusy = () => busyWalletId() === grp().wallet_id;
                                const isOn = () => releaseOverrideOn();
                                const isBurnOn = () => exemptDailyOn();
                                return (
                                  <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap' }}>
                                    <button
                                      type="button"
                                      class={`dp-reserve-btn ${
                                        isOn()
                                          ? 'dp-reserve-btn--relock'
                                          : 'dp-reserve-btn--release'
                                      }`}
                                      disabled={isBusy()}
                                      onClick={() =>
                                        void toggleReserveRelease(card, grp(), !isOn())
                                      }
                                    >
                                      {isBusy()
                                        ? 'Updating…'
                                        : isOn()
                                          ? 'Re-lock reserve'
                                          : "Release today's reserve"}
                                    </button>
                                    <Show when={isQuickBurnCard()}>
                                      <button
                                        type="button"
                                        class={`dp-reserve-btn ${
                                          isBurnOn()
                                            ? 'dp-reserve-btn--relock'
                                            : 'dp-reserve-btn--release'
                                        }`}
                                        disabled={isBusy()}
                                        onClick={() =>
                                          void toggleQuickBurn(
                                            card,
                                            grp(),
                                            !isBurnOn(),
                                            'until_daily_reset',
                                          )
                                        }
                                      >
                                        {isBusy()
                                          ? 'Updating…'
                                          : isBurnOn()
                                            ? 'Restore daily cap'
                                            : 'Quick-burn today (exempt daily cap)'}
                                      </button>
                                    </Show>
                                    <Show when={isAlibabaCard()}>
                                      <button
                                        type="button"
                                        class={`dp-reserve-btn ${
                                          bypassPeakOn()
                                            ? 'dp-reserve-btn--relock'
                                            : 'dp-reserve-btn--release'
                                        }`}
                                        disabled={isBusy()}
                                        onClick={() =>
                                          void toggleBypassPeakHours(card, grp(), !bypassPeakOn())
                                        }
                                      >
                                        {isBusy()
                                          ? 'Updating…'
                                          : bypassPeakOn()
                                            ? 'Restore peak hours window'
                                            : 'Bypass peak hours (20:00–10:00 AST)'}
                                      </button>
                                    </Show>
                                  </div>
                                );
                              }}
                            </Show>
                          </div>
                        </Show>

                        {/* Row 7b: Whole-Factory Priority Fast Mode (OpenAI card) */}
                        <Show when={isOpenAiCard() && overrideGroup()}>
                          {(grp) => {
                            const isBusy = () => busyWalletId() === grp().wallet_id;
                            const active = () => fastModeOn();
                            return (
                              <div
                                class="dp-reserve-row"
                                style={{ 'margin-top': '8px', 'flex-wrap': 'wrap', gap: '6px' }}
                              >
                                <span
                                  class={`dp-reserve-line ${
                                    active()
                                      ? 'dp-reserve-line--unlocked'
                                      : 'dp-reserve-line--muted'
                                  }`}
                                >
                                  {active()
                                    ? `⚡ Priority Fast Mode ON${fastSwitch()?.expires_at ? ` · until ${fmtClock(fastSwitch()!.expires_at!)}` : ''}`
                                    : '⚡ Priority Fast Mode: OFF'}
                                </span>
                                <div
                                  style={{
                                    display: 'flex',
                                    gap: '6px',
                                    'flex-wrap': 'wrap',
                                    'align-items': 'center',
                                  }}
                                >
                                  <input
                                    type="time"
                                    value={fastCustomHour()}
                                    onInput={(e) => setFastCustomHour(e.currentTarget.value)}
                                    aria-label="Priority Fast Mode until hour (SDQ)"
                                    style={{
                                      padding: '2px 6px',
                                      'border-radius': '6px',
                                      'font-size': '12px',
                                    }}
                                  />
                                  <button
                                    type="button"
                                    class="dp-reserve-btn dp-reserve-btn--release"
                                    disabled={isBusy()}
                                    onClick={() => void setPriorityFast(card, grp(), 'until_hour')}
                                  >
                                    Until HH:MM
                                  </button>
                                  <button
                                    type="button"
                                    class="dp-reserve-btn dp-reserve-btn--release"
                                    disabled={isBusy()}
                                    onClick={() => void setPriorityFast(card, grp(), 'next_curfew')}
                                  >
                                    Until Curfew
                                  </button>
                                  <button
                                    type="button"
                                    class="dp-reserve-btn dp-reserve-btn--release"
                                    disabled={isBusy()}
                                    onClick={() =>
                                      void setPriorityFast(card, grp(), 'until_daily_reset')
                                    }
                                  >
                                    Until Daily Reset
                                  </button>
                                  <button
                                    type="button"
                                    class="dp-reserve-btn dp-reserve-btn--release"
                                    disabled={isBusy()}
                                    onClick={() =>
                                      void setPriorityFast(card, grp(), 'until_weekly_reset')
                                    }
                                  >
                                    Until Weekly Reset
                                  </button>
                                  <Show when={active()}>
                                    <button
                                      type="button"
                                      class="dp-reserve-btn dp-reserve-btn--relock"
                                      disabled={isBusy()}
                                      onClick={() => void setPriorityFast(card, grp(), 'off')}
                                    >
                                      OFF
                                    </button>
                                  </Show>
                                </div>
                              </div>
                            );
                          }}
                        </Show>

                        {/* Row 8: Clean reset timing block (Today resets vs Week/Month resets) */}
                        <Show when={todayReset() || periodReset()}>
                          <div class="dp-resets">
                            <Show when={todayReset()}>
                              <div class="dp-reset-row">
                                <span class="dp-reset-row__label">Today resets</span>
                                <span class="dp-reset-row__value">{todayReset()}</span>
                              </div>
                            </Show>
                            <Show when={periodReset()}>
                              <div class="dp-reset-row">
                                <span class="dp-reset-row__label">{periodTitle(card)} resets</span>
                                <span class="dp-reset-row__value">{periodReset()}</span>
                              </div>
                            </Show>
                          </div>
                        </Show>
                      </div>
                    </section>
                  );
                }}
              </For>
            </div>
          )}
        </Show>
      </Show>
    </>
  );
}
