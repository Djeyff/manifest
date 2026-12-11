import { For, Show, createSignal, onCleanup, onMount } from 'solid-js';
import { Title } from '@solidjs/meta';
import { Callout, Pill, WalletChip } from '../components/wallet-console/Console';
import {
  PUBLIC_CARD_ORDER,
  getPublicQuota,
  type PublicQuotaFeed,
  type PublicQuotaWalletV2,
} from '../services/api/public-quota';
import {
  fetchWalletOverrides,
  formatOverrideExpiry,
  overrideSwitchLabel,
  setWalletOverride,
  undoWalletOverride,
  type WalletOverrideView,
  type WalletOverridesListResult,
} from '../services/api/wallet-settings';

/**
 * Public quota page (ret500-nodupe) — the always-served wallet CARDS.
 *
 * RET-811-A: one card per WALLET (MAIN, BACKUP, MM, GEMINI) — no per-key
 * rows anywhere on this view. Each card shows three bars (Today, 5 hours,
 * Week), the day's maths spelled out, today's reserve, the pace chip and the
 * wallet's own reset clock. NO login wall: parked wallets keep their card,
 * a dead provider poll degrades to a STALE outline over last-known values.
 *
 * Loading is signal-based (not createResource): a failed fetch must render
 * the shell + an error callout, not throw out of the render tree.
 */

const REFRESH_MS = 30_000;
const OWNER_TZ = 'America/Santo_Domingo';

type Tone = 'ok' | 'warn' | 'bad' | 'flat';

/** The owner's zone (AST) — every time on this page is local to the owner. */
function fmtLocal(iso: string | null | undefined, withDate = false): string {
  if (!iso) return '--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: OWNER_TZ,
    hour: 'numeric',
    minute: '2-digit',
    ...(withDate ? { weekday: 'short', month: 'short', day: 'numeric' } : {}),
  }).format(d);
}

function fmtLocalTime(iso: string | null | undefined): string {
  return fmtLocal(iso, false);
}

function pct(value: number | null | undefined): string {
  return value === null || value === undefined ? '--' : `${value.toFixed(1)}%`;
}

/** The pace chip label (the owner reads ON PACE, not ON_PACE). */
function paceLabel(pace: PublicQuotaWalletV2['pace']): string {
  if (pace === 'FAST') return 'FAST';
  if (pace === 'SLOW') return 'SLOW';
  if (pace === 'ON_PACE') return 'ON PACE';
  return 'PACE UNKNOWN';
}

/**
 * Colour by what is LEFT (never by what is used): 30%+ green, 10-30 amber,
 * under 10 red. A parked wallet is always grey.
 */
export function toneByLeft(leftPct: number | null, parked: boolean): Tone {
  if (parked) return 'flat';
  if (leftPct === null) return 'flat';
  if (leftPct >= 30) return 'ok';
  if (leftPct >= 10) return 'warn';
  return 'bad';
}

function toneClass(tone: Tone): string {
  return `pq-bar--${tone}`;
}

/** The axis a bar is drawn on: 0..100% of the bar's own window. */
function axisMax(used: number | null, allowed: number | null): number {
  const candidates = [used ?? 0, allowed ?? 0].filter((v) => v > 0);
  if (candidates.length === 0) return 100;
  return Math.max(...candidates) * 1.25;
}

export default function Quota() {
  const [feed, setFeed] = createSignal<PublicQuotaFeed | null>(null);
  const [overrides, setOverrides] = createSignal<WalletOverridesListResult | null>(null);
  const [undoingKey, setUndoingKey] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [refreshing, setRefreshing] = createSignal(false);

  const loadOverrides = async () => {
    // Owner-only endpoint: silently resolves to null for public / unauthenticated viewers.
    try {
      setOverrides(await fetchWalletOverrides());
    } catch {
      setOverrides(null);
    }
  };

  const clearOverrideFromBanner = async (item: WalletOverrideView) => {
    const key = `${item.wallet_id}:${item.switch_key}`;
    setUndoingKey(key);
    try {
      if (item.last_audit_id) {
        await undoWalletOverride(item.last_audit_id);
      } else {
        await setWalletOverride(item.wallet_id, item.switch_key, {
          enabled: false,
          reason: 'Cleared from /quota active-overrides banner',
        });
      }
      await loadOverrides();
    } catch {
      // Keep banner state if request failed; owner can retry in Settings.
    } finally {
      setUndoingKey(null);
    }
  };

  const load = async (manual = false) => {
    if (manual) setRefreshing(true);
    try {
      const [data] = await Promise.all([getPublicQuota(), loadOverrides()]);
      setFeed(data);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (manual) setRefreshing(false);
    }
  };

  onMount(() => {
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    onCleanup(() => clearInterval(timer));
  });

  /**
   * The cards to render. The v2 feed carries them; if an OLD backend answers
   * (no `wallets_v2`) the page still renders the three known wallets from
   * the v1 map instead of blanking.
   */
  const cards = (): PublicQuotaWalletV2[] => {
    const data = feed();
    if (!data) return [];
    if (data.wallets_v2?.length) {
      return PUBLIC_CARD_ORDER.map((name) => data.wallets_v2!.find((c) => c.name === name)).filter(
        (c): c is PublicQuotaWalletV2 => Boolean(c),
      );
    }
    const legacy = (['MAIN', 'BACKUP', 'MM'] as const)
      .map((name) => data.wallets[name])
      .filter((w): w is NonNullable<typeof w> => Boolean(w))
      .map<PublicQuotaWalletV2>((w) => ({
        name: w.name,
        plan_name: planOf(w.name),
        source: w.source,
        used_today_pct: w.used_today_pct,
        allowed_today_pct: w.allowed_today_pct,
        base_pct: w.formula.base_pct,
        reserve_today_pct: w.formula.reserve_pct,
        rollover_pct: w.formula.rollover_pool_pct,
        day_resets_at: null,
        five_h_used_pct: w.five_h_pct_left === null ? null : 100 - w.five_h_pct_left,
        five_h_resets_at: w.five_h_reset_at,
        five_h_rule: 'min-across-wallet-keys',
        weekly_used_pct: w.weekly_spent_pct,
        weekly_pct_left: w.weekly_pct_left,
        weekly_resets_at: w.weekly_reset_at ?? w.week_reset_at ?? null,
        pace: w.pace,
        parked: w.parked,
        stale: w.stale,
        polled_at: w.polled_at,
        limit_exposed: true,
        counter: null,
        note: w.note,
      }));
    return legacy;
  };

  /**
   * Today's caption: the maths, today's reserve and the day reset.
   *
   * RET-811-F1 (D1): the `= allowed` equation is printed ONLY when the terms
   * actually sum to the allowed line (|sum - allowed| < 0.05). The governor's
   * identity is not stable over time (the reserve unlock and the chained
   * rollover move between ticks), so when the terms do not sum we print them
   * as components and state the allowed line separately — never a false
   * equation.
   */
  const todayCaption = (c: PublicQuotaWalletV2): string => {
    const parts: string[] = [];
    const terms: number[] = [];
    if (c.base_pct !== null) {
      parts.push(`${c.base_pct.toFixed(1)}% base`);
      terms.push(c.base_pct);
    }
    if (c.reserve_today_pct !== null) {
      parts.push(`${c.reserve_today_pct.toFixed(1)}% reserve`);
      terms.push(c.reserve_today_pct);
    }
    if (c.rollover_pct !== null) {
      parts.push(`${c.rollover_pct.toFixed(1)}% rollover`);
      terms.push(c.rollover_pct);
    }
    const allowed = c.allowed_today_pct;
    // The equation must hold AS PRINTED: the owner reads the rounded terms,
    // so the check is done on the printed (1 dp) values — a raw sum that
    // only holds before rounding would still read as a false equation
    // ("10.0 + 4.3 + 11.4 = 25.6").
    const printedSum = terms.reduce((a, b) => a + Number(b.toFixed(1)), 0);
    const printedAllowed = allowed === null ? null : Number(allowed.toFixed(1));
    const holds =
      printedAllowed !== null && parts.length > 0 && Math.abs(printedSum - printedAllowed) < 0.05;
    const head = holds
      ? `${parts.join(' + ')} = allowed ${printedAllowed!.toFixed(1)}%`
      : `${parts.join(' + ')}${parts.length ? ' · ' : ''}allowed ${
          allowed === null ? '--' : `${allowed.toFixed(1)}%`
        }${allowed === null ? '' : ' (governor line)'}`;
    const reserve =
      c.reserve_today_pct === null ? '' : ` - reserve today ${c.reserve_today_pct.toFixed(1)}%`;
    const reset = c.day_resets_at ? ` - day resets ${fmtLocalTime(c.day_resets_at)}` : '';
    return `${head}${reserve}${reset}`;
  };

  /** The plan chip shown on a card. */
  const planOf = (name: string): string => {
    if (name === 'MAIN') return 'GLM Coding Max';
    if (name === 'BACKUP') return 'GLM Coding Pro';
    if (name === 'MM') return 'MiniMax token plan';
    return name;
  };

  /**
   * The v1 wallet's own HALTED flag (the governor halted the wallet).
   *
   * A parked wallet is grey, not halted, so the chip only fires when the
   * wallet is NOT parked.
   */
  const isHalted = (name: string): boolean => {
    const w = feed()?.wallets?.[name as 'MAIN' | 'MM' | 'BACKUP'];
    return w?.halted === true;
  };

  /**
   * The status chip(s): PARKED / HALTED / STALE / pace.
   *
   * A parked AND stale wallet shows both chips — parking and staleness are
   * different facts and the owner needs to see each.
   */
  const statusChips = (
    c: PublicQuotaWalletV2,
  ): Array<{ label: string; tone: 'drain' | 'warn' | 'ok' }> => {
    const chips: Array<{ label: string; tone: 'drain' | 'warn' | 'ok' }> = [];
    if (c.parked) chips.push({ label: 'PARKED', tone: 'drain' });
    if (isHalted(c.name) && !c.parked) chips.push({ label: 'HALTED', tone: 'warn' });
    if (c.stale) chips.push({ label: 'STALE', tone: 'warn' });
    if (c.pace === 'FAST') chips.push({ label: 'FAST', tone: 'warn' });
    else if (c.pace === 'SLOW') chips.push({ label: 'SLOW', tone: 'ok' });
    else if (c.pace === 'ON_PACE') chips.push({ label: 'ON PACE', tone: 'ok' });
    return chips;
  };

  return (
    <>
      <Title>Quota · Manifest</Title>
      <div class="wc-page-header pq-page">
        <div>
          <h1>Retena quota</h1>
          <div class="wc-breadcrumb">
            <Show when={feed()?.polled_at} fallback="updated -- - auto every 30 s">
              updated {fmtLocalTime(feed()!.polled_at)} - auto every 30 s
            </Show>
          </div>
        </div>
        <div class="wc-header-controls">
          <a class="pq-btn" href="/wallets/settings" aria-label="Open the wallet console settings">
            Settings
          </a>
          <button
            type="button"
            class="pq-btn pq-btn--primary"
            disabled={refreshing()}
            onClick={() => void load(true)}
          >
            {refreshing() ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>

      <main class="pq-page" aria-label="Quota status">
        <Show when={(overrides()?.active_count ?? 0) > 0}>
          <div class="wc-override-banner" role="region" aria-label="Active cockpit overrides">
            <div class="wc-override-banner__text">
              <strong>Active overrides ({overrides()!.active_count}):</strong>
              <div class="wc-override-banner__items">
                <For each={overrides()!.active}>
                  {(item) => {
                    const key = `${item.wallet_id}:${item.switch_key}`;
                    return (
                      <span class="wc-override-chip">
                        <span>
                          {item.wallet_name} · {overrideSwitchLabel(item.switch_key)} (
                          {formatOverrideExpiry(item.expiry_mode, item.expires_at)})
                        </span>
                        <button
                          type="button"
                          class="pq-btn"
                          disabled={undoingKey() !== null}
                          onClick={() => void clearOverrideFromBanner(item)}
                        >
                          {undoingKey() === key
                            ? 'Clearing…'
                            : item.last_audit_id
                              ? 'Undo'
                              : 'Turn off'}
                        </button>
                      </span>
                    );
                  }}
                </For>
              </div>
            </div>
            <a class="pq-btn" href="/wallets/settings">
              Manage overrides
            </a>
          </div>
        </Show>

        <Show when={error()}>
          <Callout tone="danger">
            The quota feed could not be read ({error()}). The page keeps the last known values — the
            backend serves last-known numbers with a STALE badge on a failed poll; this row is the
            retry notice.
          </Callout>
        </Show>

        <Show
          when={feed()}
          fallback={
            <div class="wc-state" role="status">
              Loading quota…
            </div>
          }
        >
          {(data) => (
            <>
              <Show when={data().ration_available === false}>
                <Callout tone="warn">
                  No governor state is published (
                  {data().ration_unavailable_reason ?? 'unavailable'}) — last-known numbers are
                  shown where the day maths is missing.
                </Callout>
              </Show>

              <div class="pq-cards">
                <For each={cards()}>
                  {(card) => {
                    const todayMax = () => axisMax(card.used_today_pct, card.allowed_today_pct);
                    // Today's "left" is the share of TODAY's allowance still
                    // unused (the same scale the colour rule speaks in).
                    const todayLeft = () =>
                      card.allowed_today_pct === null || card.used_today_pct === null
                        ? null
                        : Math.max(
                            0,
                            ((card.allowed_today_pct - card.used_today_pct) /
                              card.allowed_today_pct) *
                              100,
                          );
                    const fiveHLeft = () =>
                      card.five_h_used_pct === null
                        ? null
                        : Math.max(0, 100 - card.five_h_used_pct);
                    const weekLeft = () => card.weekly_pct_left;
                    return (
                      <section
                        class={`pq-card${card.stale ? ' pq-card--stale' : ''}${
                          card.parked ? ' pq-card--parked' : ''
                        }`}
                        data-wallet={card.name}
                        aria-label={`${card.name} quota`}
                      >
                        <header class="pq-card__head">
                          <div class="pq-card__id">
                            <WalletChip
                              tone={
                                card.name === 'MAIN'
                                  ? 'main'
                                  : card.name === 'MM'
                                    ? 'mm'
                                    : card.name === 'BACKUP'
                                      ? 'backup'
                                      : 'gemini'
                              }
                            >
                              {card.name}
                            </WalletChip>
                            <span class="pq-card__plan">{card.plan_name}</span>
                          </div>
                          <div class="pq-card__chips">
                            <For each={statusChips(card)}>
                              {(c) => <Pill tone={c.tone}>{c.label}</Pill>}
                            </For>
                          </div>
                        </header>

                        <Show
                          when={card.limit_exposed !== false}
                          fallback={
                            <div class="pq-card__counter">
                              <div class="pq-card__counter-title">Our request counter</div>
                              <div class="pq-card__counter-grid">
                                <span>
                                  today <b>{card.counter?.today ?? '--'}</b>
                                </span>
                                <span>
                                  5h <b>{card.counter?.five_h ?? '--'}</b>
                                </span>
                                <span>
                                  week <b>{card.counter?.week ?? '--'}</b>
                                </span>
                              </div>
                              <Show when={card.note}>
                                <div class="wc-note">{card.note}</div>
                              </Show>
                            </div>
                          }
                        >
                          {/* 1 — Today: used % with a tick at allowed %. */}
                          <div class="pq-bar">
                            <div class="pq-bar__row">
                              <span class="pq-bar__label">Today</span>
                              <span class="pq-bar__value">
                                {pct(card.used_today_pct)} used · {pct(todayLeft())} left
                              </span>
                            </div>
                            <div
                              class={`pq-bar__track ${toneClass(toneByLeft(todayLeft(), card.parked))}`}
                              role="img"
                              aria-label={`${card.name}: today ${pct(card.used_today_pct)} used, allowed ${pct(
                                card.allowed_today_pct,
                              )}, ${pct(todayLeft())} left of today.`}
                            >
                              <div
                                class="pq-bar__fill"
                                style={{
                                  width: `${Math.min(
                                    100,
                                    ((card.used_today_pct ?? 0) / todayMax()) * 100,
                                  )}%`,
                                }}
                              />
                              <Show when={card.allowed_today_pct !== null}>
                                <div
                                  class="pq-bar__tick"
                                  style={{
                                    left: `${Math.min(
                                      100,
                                      (card.allowed_today_pct! / todayMax()) * 100,
                                    )}%`,
                                  }}
                                />
                              </Show>
                            </div>
                            <div class="pq-bar__caption">{todayCaption(card)}</div>
                          </div>

                          {/* 2 — 5 hours. */}
                          <div class="pq-bar">
                            <div class="pq-bar__row">
                              <span class="pq-bar__label">5 hours</span>
                              <span class="pq-bar__value">
                                {pct(card.five_h_used_pct)} used · {pct(fiveHLeft())} left
                              </span>
                            </div>
                            <div
                              class={`pq-bar__track ${toneClass(toneByLeft(fiveHLeft(), card.parked))}`}
                              role="img"
                              aria-label={`${card.name}: 5 hours ${pct(card.five_h_used_pct)} used, ${pct(
                                fiveHLeft(),
                              )} left.`}
                            >
                              <div
                                class="pq-bar__fill"
                                style={{ width: `${Math.min(100, card.five_h_used_pct ?? 0)}%` }}
                              />
                            </div>
                            <div class="pq-bar__caption">
                              {card.five_h_resets_at
                                ? `resets ${fmtLocalTime(card.five_h_resets_at)}`
                                : 'reset not published'}
                            </div>
                          </div>

                          {/* 3 — Week. */}
                          <div class="pq-bar">
                            <div class="pq-bar__row">
                              <span class="pq-bar__label">Week</span>
                              <span class="pq-bar__value">
                                {pct(card.weekly_used_pct)} used · {pct(weekLeft())} left
                              </span>
                            </div>
                            <div
                              class={`pq-bar__track ${toneClass(toneByLeft(weekLeft(), card.parked))}`}
                              role="img"
                              aria-label={`${card.name}: week ${pct(card.weekly_used_pct)} used, ${pct(
                                weekLeft(),
                              )} left.`}
                            >
                              <div
                                class="pq-bar__fill"
                                style={{ width: `${Math.min(100, card.weekly_used_pct ?? 0)}%` }}
                              />
                            </div>
                            <div class="pq-bar__caption">
                              {card.weekly_resets_at
                                ? `resets ${fmtLocal(card.weekly_resets_at, true)}`
                                : 'reset not published'}
                            </div>
                          </div>

                          <Show when={card.stale}>
                            <div class="pq-card__stale">
                              last update {fmtLocalTime(card.polled_at)}
                            </div>
                          </Show>
                        </Show>

                        <Show when={card.note && card.limit_exposed !== false}>
                          <div class="wc-note">{card.note}</div>
                        </Show>
                      </section>
                    );
                  }}
                </For>
              </div>

              <footer class="pq-footer">
                Public keyless feed - auto-refresh 30 s - no accounts or tokens on device
              </footer>
            </>
          )}
        </Show>
      </main>
    </>
  );
}
