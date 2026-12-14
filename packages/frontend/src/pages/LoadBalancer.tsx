import { For, Show, createResource, createSignal, onCleanup, onMount } from 'solid-js';
import { Title } from '@solidjs/meta';
import {
  getAdmissionMonitor,
  getWalletConsoleAccess,
  type AdmissionMonitorSnapshot,
  type AdmissionProviderRow,
} from '../services/api/wallet-console';
import { Callout } from '../components/wallet-console/Console';

/**
 * Live Admission Monitor (`/wallets/balancer`).
 *
 * Repurposed from the legacy Z.AI/MiniMax load balancer into a live
 * `mnfs-admission` telemetry monitor: real-time global concurrency & queue
 * depth, per-provider pacing & slot gaps, OpenAI concurrency/budget gates,
 * active 429 holds / halts, and gateway flow counters.
 */

const REFRESH_MS = 5_000;
const OWNER_TZ = 'America/Santo_Domingo';

function clampPct(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, v));
}

function fmtNum(v: number | null | undefined): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  return new Intl.NumberFormat('en-US').format(v);
}

function fmtUptime(sec: number | null | undefined): string | null {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return null;
  const totalMin = Math.floor(sec / 60);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function fmtClock(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Intl.DateTimeFormat('en-US', {
    timeZone: OWNER_TZ,
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  }).format(new Date(ms));
}

function fmtShortClock(iso: string | null | undefined): string | null {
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

function fmtSeconds(s: number | null | undefined): string {
  if (typeof s !== 'number' || !Number.isFinite(s) || s <= 0) return 'now';
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  if (s >= 60) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${s}s`;
}

function providerPalette(row: AdmissionProviderRow): 'openai' | 'alibaba' | 'idle' {
  const k = row.key.toLowerCase();
  if (k === 'openai' || k === 'codex') return 'openai';
  if (k === 'alibaba' || k === 'qwen') return 'alibaba';
  return 'idle';
}

export default function LoadBalancer() {
  const [access] = createResource(getWalletConsoleAccess);
  const [snap, { refetch }] = createResource(
    () => access()?.owner === true,
    async (): Promise<AdmissionMonitorSnapshot> => getAdmissionMonitor(),
  );
  const [showRetired, setShowRetired] = createSignal(false);
  const [refreshing, setRefreshing] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  const refresh = async (manual = false) => {
    if (manual) setRefreshing(true);
    try {
      await refetch();
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not refresh admission telemetry.');
    } finally {
      if (manual) setRefreshing(false);
    }
  };

  let timer: ReturnType<typeof setInterval> | undefined;
  onMount(() => {
    timer = setInterval(() => void refresh(false), REFRESH_MS);
  });
  onCleanup(() => {
    if (timer) clearInterval(timer);
  });

  const activeProviders = () =>
    (snap()?.providers ?? []).filter((p) => p.active_wallet || p.in_flight > 0);

  const retiredProviders = () =>
    (snap()?.providers ?? []).filter((p) => !p.active_wallet && p.in_flight === 0);

  const slotFillPct = () => {
    const g = snap()?.global;
    if (!g || g.ceiling <= 0) return 0;
    return clampPct((g.in_flight / g.ceiling) * 100);
  };

  const slotTone = (): 'ok' | 'warn' | 'err' => {
    const g = snap()?.global;
    if (!g) return 'ok';
    if (g.in_flight >= g.ceiling) return 'err';
    if (g.in_flight >= g.target) return 'warn';
    return 'ok';
  };

  const queueTone = (): 'ok' | 'warn' | 'err' => {
    const g = snap()?.global;
    if (!g) return 'ok';
    if (g.queue_waiting.total >= Math.max(1, g.queue_max * 0.75)) return 'err';
    if (g.queue_waiting.total > 0) return 'warn';
    return 'ok';
  };

  const holdTone = (): 'ok' | 'warn' | 'err' => {
    const g = snap()?.global;
    if (!g) return 'ok';
    if (g.halted || g.stop_active) return 'err';
    if (g.held_429_now > 0 || (snap()?.active_halts.length ?? 0) > 0) return 'warn';
    return 'ok';
  };

  return (
    <>
      <Title>Admission monitor · Manifest</Title>
      <Show when={access()?.owner === false}>
        <div class="wc-gate">
          <h1>Owner only</h1>
          <p class="wc-note">
            The admission monitor is restricted to the tenant owner. Sign in as the owner to inspect
            live gateway concurrency, queueing, and pacing.
          </p>
        </div>
      </Show>

      <Show when={access()?.owner !== false}>
        <div class="wc-page-header">
          <div>
            <h1>Admission monitor</h1>
            <div class="wc-breadcrumb">
              Live concurrency, queue &amp; pacing
              <Show when={snap()?.fetched_at}>
                {' · '}updated {fmtClock(snap()!.fetched_at)}
              </Show>
              <Show when={fmtUptime(snap()?.uptime_s)}>{(u) => ` · uptime ${u()}`}</Show>
            </div>
          </div>
          <div class="wc-header-controls">
            <span class="adm-live-badge" aria-label="Auto-refreshing every 5 seconds">
              <span class="adm-live-badge__dot" aria-hidden="true" />
              Live · 5s
            </span>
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

        <Show
          when={snap()}
          fallback={
            <div class="wc-state" role="status">
              Loading live admission telemetry…
            </div>
          }
        >
          {(data) => (
            <>
              <Show when={!data().available}>
                <Callout tone="danger">
                  Admission proxy unreachable: {data().error ?? 'no response from mnfs-admission'}
                </Callout>
              </Show>

              <Show when={data().available && data().global}>
                {(g) => (
                  <>
                    {/* Row 1: 4 Live KPI Hero Cards */}
                    <div class="adm-kpi-grid">
                      <section class="adm-kpi" aria-label="In-flight slots">
                        <div class="adm-kpi__head">
                          <span class="adm-kpi__label">In-flight slots</span>
                          <span class={`dp-chip dp-chip--${slotTone()}`}>
                            {slotTone() === 'err'
                              ? 'At ceiling'
                              : slotTone() === 'warn'
                                ? 'Near target'
                                : 'Healthy'}
                          </span>
                        </div>
                        <div class="adm-kpi__value">
                          <span class={`adm-kpi__num dp-hero-num--${slotTone()}`}>
                            {g().in_flight}
                          </span>
                          <span class="adm-kpi__denom">
                            / {g().target} target · {g().ceiling} ceil
                          </span>
                        </div>
                        <div
                          class="dp-bar dp-bar--strip"
                          role="img"
                          aria-label={`${g().in_flight} of ${g().ceiling} ceiling slots in use`}
                        >
                          <div
                            class={`dp-bar__fill adm-fill--${slotTone()}`}
                            style={{ width: `${slotFillPct()}%` }}
                          />
                        </div>
                        <div class="adm-kpi__sub">
                          {g().voice_reserved_slots} slots reserved for voice
                        </div>
                      </section>

                      <section class="adm-kpi" aria-label="Queue waiting">
                        <div class="adm-kpi__head">
                          <span class="adm-kpi__label">Queue waiting</span>
                          <span class={`dp-chip dp-chip--${queueTone()}`}>
                            {g().queue_waiting.total === 0
                              ? 'Empty'
                              : `${g().queue_waiting.total} queued`}
                          </span>
                        </div>
                        <div class="adm-kpi__value">
                          <span class={`adm-kpi__num dp-hero-num--${queueTone()}`}>
                            {g().queue_waiting.total}
                          </span>
                          <span class="adm-kpi__denom">/ {g().queue_max} max</span>
                        </div>
                        <div class="adm-kpi__sub">
                          Voice {g().queue_waiting.voice} · Owner {g().queue_waiting.owner} ·
                          Default {g().queue_waiting.default}
                        </div>
                        <div class="adm-kpi__sub">
                          Max wait {Math.round(g().queue_wait_max_ms / 1000)}s
                        </div>
                      </section>

                      <section class="adm-kpi" aria-label="Active 429 holds and halts">
                        <div class="adm-kpi__head">
                          <span class="adm-kpi__label">429 holds &amp; halts</span>
                          <span class={`dp-chip dp-chip--${holdTone()}`}>
                            {holdTone() === 'err'
                              ? 'Halted'
                              : holdTone() === 'warn'
                                ? 'Backoff'
                                : 'All clear'}
                          </span>
                        </div>
                        <div class="adm-kpi__value">
                          <span class={`adm-kpi__num dp-hero-num--${holdTone()}`}>
                            {g().held_429_now}
                          </span>
                          <span class="adm-kpi__denom">
                            active 429 · {data().active_halts.length} halts
                          </span>
                        </div>
                        <div class="adm-kpi__sub">
                          {g().last_error_code
                            ? `Last provider error code: ${g().last_error_code}`
                            : 'No provider error codes'}
                        </div>
                      </section>

                      <section class="adm-kpi" aria-label="Pacing policy">
                        <div class="adm-kpi__head">
                          <span class="adm-kpi__label">Pacing policy</span>
                          <span
                            class={`dp-chip dp-chip--${
                              data().policy?.error ? 'err' : data().policy?.enabled ? 'ok' : 'muted'
                            }`}
                          >
                            {data().policy?.error
                              ? 'Error'
                              : data().policy?.enabled
                                ? 'Active'
                                : 'Off'}
                          </span>
                        </div>
                        <div class="adm-kpi__value">
                          <span class="adm-kpi__num adm-kpi__num--sm">
                            {fmtShortClock(data().policy?.mtime_iso) ?? '—'}
                          </span>
                        </div>
                        <div class="adm-kpi__sub">
                          {data().policy?.error
                            ? data().policy!.error
                            : `Reloads: ${fmtNum(data().policy?.reloads)} · ${data().service ?? 'mnfs-admission'}`}
                        </div>
                      </section>
                    </div>

                    {/* Row 2: Active Halts / 429 Cooldowns (only prominent when active) */}
                    <Show when={data().active_halts.length > 0 || g().halted || g().stop_active}>
                      <div class="adm-halts">
                        <Show when={g().halted || g().stop_active}>
                          <Callout tone="danger">
                            Global admission stop active
                            {g().halted ? ' (halted)' : ''}
                            {g().stop_active ? ' (stop flag set)' : ''}.
                          </Callout>
                        </Show>
                        <For each={data().active_halts}>
                          {(h) => (
                            <div class="adm-halt-row">
                              <span class="dp-chip dp-chip--warn">{h.scope}</span>
                              <strong>{h.name}</strong>
                              <span class="adm-halt-row__meta">
                                {h.reason ? `${h.reason} · ` : ''}
                                clears in {fmtSeconds(h.remaining_s)}
                                {h.until_iso ? ` (${fmtShortClock(h.until_iso)})` : ''}
                              </span>
                            </div>
                          )}
                        </For>
                      </div>
                    </Show>

                    {/* Row 3: Per-Provider Concurrency & Pacing Cards */}
                    <section class="adm-section" aria-label="Per-provider pacing">
                      <div class="adm-section__head">
                        <h2>Per-provider concurrency &amp; pacing</h2>
                        <Show when={retiredProviders().length > 0}>
                          <button
                            type="button"
                            class="dp-reserve-btn dp-reserve-btn--relock"
                            onClick={() => setShowRetired((v) => !v)}
                          >
                            {showRetired()
                              ? 'Hide retired providers'
                              : `Show retired providers (${retiredProviders().length})`}
                          </button>
                        </Show>
                      </div>

                      <div class="adm-provider-grid">
                        <For
                          each={
                            showRetired()
                              ? [...activeProviders(), ...retiredProviders()]
                              : activeProviders()
                          }
                        >
                          {(p) => {
                            const denom = () => Math.max(1, p.limit || p.target);
                            const fill = () => clampPct((p.in_flight / denom()) * 100);
                            const isOpenAi = () => p.key.toLowerCase() === 'openai';
                            const gates = () => data().openai_gates;
                            return (
                              <article
                                class={`dp-card dp-card--${providerPalette(p)} adm-provider-card`}
                                data-provider={p.key}
                              >
                                <div class="dp-card__stripe" aria-hidden="true" />
                                <div class="dp-card__body">
                                  <header class="dp-card__head">
                                    <div class="dp-card__title-group">
                                      <h3 class="dp-card__title">{p.label}</h3>
                                      <span class="dp-chip dp-chip--plan">
                                        {p.slot_gap_ms > 0 ? `${p.slot_gap_ms}ms gap` : '0ms gap'}
                                      </span>
                                    </div>
                                    <div class="dp-card__chips">
                                      <span class={`dp-chip dp-chip--${p.paced ? 'warn' : 'ok'}`}>
                                        {p.paced ? 'Paced' : 'Unpaced'}
                                      </span>
                                    </div>
                                  </header>

                                  <div class="adm-provider-stat">
                                    <span class="adm-provider-stat__big">{p.in_flight}</span>
                                    <span class="adm-provider-stat__sub">
                                      in-flight · target {p.target} · limit {p.limit}
                                    </span>
                                  </div>

                                  <div
                                    class="dp-bar dp-bar--strip"
                                    role="img"
                                    aria-label={`${p.label}: ${p.in_flight} of ${p.limit} slots`}
                                  >
                                    <div class="dp-bar__fill" style={{ width: `${fill()}%` }} />
                                  </div>

                                  <Show when={isOpenAi() && gates()}>
                                    {(og) => (
                                      <div class="adm-gates">
                                        <div class="adm-gate-row">
                                          <span class="adm-gate-row__label">Concurrency caps</span>
                                          <span class="adm-gate-row__val">
                                            Astra max {og().max_astra} · Luna max {og().max_luna} ·
                                            wait {og().conc_wait_s}s
                                          </span>
                                        </div>
                                        <div class="adm-gate-row">
                                          <span class="adm-gate-row__label">
                                            Daily budget gates
                                          </span>
                                          <span class="adm-gate-row__val">
                                            throttle {og().pct_throttle}% ({og().throttle_ms}ms) ·
                                            no-bg {og().pct_no_bg}% · owner-only{' '}
                                            {og().pct_owner_only}% · stop {og().pct_hard_stop}%
                                          </span>
                                        </div>
                                        <div class="adm-gate-row">
                                          <span class="adm-gate-row__label">OpenAI gate hits</span>
                                          <span class="adm-gate-row__val">
                                            {fmtNum(og().throttled)} throttled ·{' '}
                                            {fmtNum(og().rejected_owner_only)} owner-only ·{' '}
                                            {fmtNum(og().rejected_hard_stop)} hard-stop ·{' '}
                                            {fmtNum(og().conc_rejected)} conc
                                          </span>
                                        </div>
                                      </div>
                                    )}
                                  </Show>
                                </div>
                              </article>
                            );
                          }}
                        </For>
                      </div>
                    </section>

                    {/* Row 4: Compact Gateway Traffic & Gate Counters */}
                    <Show when={data().totals}>
                      {(t) => (
                        <section class="adm-section" aria-label="Gateway counters">
                          <div class="adm-section__head">
                            <h2>Gateway counters</h2>
                            <span class="wc-note">Cumulative since admission pod boot</span>
                          </div>
                          <div class="adm-counters-grid">
                            <div class="adm-counter-panel">
                              <h3>Admission flow</h3>
                              <div class="dp-reset-row">
                                <span class="dp-reset-row__label">Admitted</span>
                                <span class="dp-reset-row__value">{fmtNum(t().admitted)}</span>
                              </div>
                              <div class="dp-reset-row">
                                <span class="dp-reset-row__label">Queued (served after wait)</span>
                                <span class="dp-reset-row__value">{fmtNum(t().queued)}</span>
                              </div>
                              <div class="dp-reset-row">
                                <span class="dp-reset-row__label">Owner priority admitted</span>
                                <span class="dp-reset-row__value">
                                  {fmtNum(t().owner_admitted)}
                                </span>
                              </div>
                              <div class="dp-reset-row">
                                <span class="dp-reset-row__label">Voice admitted / queued</span>
                                <span class="dp-reset-row__value">
                                  {fmtNum(t().voice_admitted)} / {fmtNum(t().voice_queued)}
                                  {t().voice_max_wait_ms > 0
                                    ? ` (max ${t().voice_max_wait_ms}ms)`
                                    : ''}
                                </span>
                              </div>
                              <div class="dp-reset-row">
                                <span class="dp-reset-row__label">OV dedupe hits</span>
                                <span class="dp-reset-row__value">
                                  {fmtNum(t().ov_dedupe_hits)}
                                </span>
                              </div>
                            </div>

                            <div class="adm-counter-panel">
                              <h3>Protections &amp; denials</h3>
                              <div class="dp-reset-row">
                                <span class="dp-reset-row__label">Account ration denied</span>
                                <span class="dp-reset-row__value">
                                  {fmtNum(t().account_ration_rejected)}
                                </span>
                              </div>
                              <div class="dp-reset-row">
                                <span class="dp-reset-row__label">Pre-halt buffer denied</span>
                                <span class="dp-reset-row__value">
                                  {fmtNum(t().ration_prehalt_denied)}
                                </span>
                              </div>
                              <div class="dp-reset-row">
                                <span class="dp-reset-row__label">
                                  429 held / released / expired
                                </span>
                                <span class="dp-reset-row__value">
                                  {fmtNum(t().held_429)} / {fmtNum(t().held_429_released)} /{' '}
                                  {fmtNum(t().held_429_expired)}
                                </span>
                              </div>
                              <div class="dp-reset-row">
                                <span class="dp-reset-row__label">Queue full / wait timeout</span>
                                <span class="dp-reset-row__value">
                                  {fmtNum(t().rejected_queue_full)} /{' '}
                                  {fmtNum(t().rejected_queue_wait)}
                                </span>
                              </div>
                              <div class="dp-reset-row">
                                <span class="dp-reset-row__label">Curfew / PSM denied</span>
                                <span class="dp-reset-row__value">
                                  {fmtNum(t().curfew_rejected)} / {fmtNum(t().psm_rejected)}
                                </span>
                              </div>
                            </div>
                          </div>
                        </section>
                      )}
                    </Show>
                  </>
                )}
              </Show>
            </>
          )}
        </Show>
      </Show>
    </>
  );
}
