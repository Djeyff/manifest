import { For, Show, createEffect, createResource, createSignal } from 'solid-js';
import { Title } from '@solidjs/meta';
import {
  WALLET_OVERRIDE_SWITCHES,
  buildKeyBindings,
  bindingRooms,
  fetchProviderKeys,
  fetchWalletAudit,
  fetchWalletOverrides,
  fetchWalletSettings,
  fetchWalletState,
  fetchWallets,
  formatOverrideExpiry,
  keysForRoom,
  overrideSwitchLabel,
  pauseOtherWallets,
  pauseWallet,
  releaseOtherWallets,
  releaseWallet,
  setWalletOverride,
  undoWalletOverride,
  updateWalletSettings,
  type ProviderKeyView,
  type WalletAuditRow,
  type WalletListItem,
  type WalletOverrideExpiryMode,
  type WalletOverrideSwitchKey,
  type WalletOverrideView,
  type WalletOverridesListResult,
  type WalletSettingsView,
  type WalletStateView,
} from '../services/api/wallet-settings.js';
import { walletDisplayName } from '../services/api/wallet-options.js';
import { Callout, Pill } from '../components/wallet-console/Console';

/**
 * Wallet settings — the real editor (RET-720, owner order D-2026-11-22-13).
 *
 * Active wallets (OpenAI / Codex, Alibaba / Qwen) lead first with quick
 * wallet filter tabs; retired Z.AI / MiniMax wallets stay tucked behind a
 * toggle so the page stays focused and uncluttered.
 */

const OWNER_TZ = 'America/Santo_Domingo';

interface WalletDraft {
  base_pct: string;
  reserve_pct: string;
  rollover_enabled: boolean;
  cross_class_pause: boolean;
  bindings: Record<string, string>;
}

interface WalletEntry {
  wallet: WalletListItem;
  settings: WalletSettingsView;
  state: WalletStateView | null;
  audit: WalletAuditRow[];
}

type PendingManualAction =
  | { kind: 'pause'; walletId: string; displayName: string }
  | { kind: 'release'; walletId: string; displayName: string }
  | { kind: 'pause-others'; walletId: string; displayName: string }
  | {
      kind: 'override';
      walletId: string;
      displayName: string;
      switchKey: WalletOverrideSwitchKey;
      nextEnabled: boolean;
      expiryMode: WalletOverrideExpiryMode;
      customUntil: string;
    };

interface SwitchExpiryDraft {
  mode: WalletOverrideExpiryMode;
  customUntil: string;
}

const OVERRIDE_SWITCH_META: Record<
  WalletOverrideSwitchKey,
  { title: string; description: string; caution?: string }
> = {
  release_reserve: {
    title: "Release today's reserve",
    description:
      "Unlock today's reserve slice until the next daily reset (unparks a governor-parked key immediately).",
  },
  exempt_curfew: {
    title: 'Exempt from curfew',
    description: 'Keep this wallet running through overnight curfew (00:30–06:05 SDQ).',
  },
  exempt_daily_quota: {
    title: 'Exempt from daily quota',
    description:
      'Remove the daily ration cap for this wallet so you can burn from the full remaining pool immediately.',
  },
  bypass_peak_hours: {
    title: 'Bypass peak hours (20:00–10:00 AST)',
    description:
      'Keep Alibaba/Qwen volume routing active 24/7 even during peak hours (20:00–10:00 AST) until expiry.',
  },
  ignore_5h_pace: {
    title: 'Ignore 5-hour pace',
    description: 'Allow burning into the 5-hour safety tail (hard provider 429 cap still binds).',
    caution:
      'Caution: ignoring 5-hour pace can burn the 5-hour window down to the provider hard limit and trigger rate-limit stops.',
  },
  priority_fast_mode: {
    title: '⚡ Priority Fast Mode',
    description:
      'Inject service_tier: "priority" on all outgoing OpenAI requests across the entire factory until expiry.',
  },
};

function walletHas5hWindow(w: WalletListItem): boolean {
  const hay = `${w.id} ${w.name}`.toLowerCase();
  if (
    hay.includes('openai') ||
    hay.includes('codex') ||
    hay.includes('alibaba') ||
    hay.includes('qwen') ||
    hay.includes('gemini') ||
    hay.includes('antigravity')
  ) {
    return false;
  }
  return true;
}

function visibleSwitchesForWallet(w: WalletListItem): WalletOverrideSwitchKey[] {
  const hay = `${w.id} ${w.name}`.toLowerCase();
  const isOpenAi = hay.includes('openai') || hay.includes('codex');
  const isAlibaba = hay.includes('alibaba') || hay.includes('qwen');
  return WALLET_OVERRIDE_SWITCHES.filter((key) => {
    if (key === 'ignore_5h_pace' && !walletHas5hWindow(w)) return false;
    if (key === 'priority_fast_mode' && !isOpenAi) return false;
    if (key === 'bypass_peak_hours' && !isAlibaba) return false;
    return true;
  });
}

function isRetiredWallet(w: WalletListItem): boolean {
  const hay = `${w.id} ${w.name}`.toLowerCase();
  return (
    hay.includes('z.ai') ||
    hay.includes('zai') ||
    hay.includes('minimax') ||
    hay.startsWith('w-main') ||
    hay.startsWith('w-backup') ||
    hay.startsWith('w-mm') ||
    /\b(main|backup|mm)\b/.test(w.name.toLowerCase())
  );
}

function walletSortRank(w: WalletListItem): number {
  const hay = `${w.id} ${w.name}`.toLowerCase();
  if (hay.includes('openai') || hay.includes('codex')) return 0;
  if (hay.includes('alibaba') || hay.includes('qwen')) return 1;
  if (hay.includes('gemini') || hay.includes('antigravity')) return 2;
  if (!isRetiredWallet(w)) return 3;
  if (hay.includes('main')) return 10;
  if (hay.includes('mm') || hay.includes('minimax')) return 11;
  if (hay.includes('backup')) return 12;
  return 20;
}

function walletPalette(w: WalletListItem, state: WalletStateView | null): string {
  if (state?.state === 'paused_by_owner' || state?.state === 'parked_by_governor') return 'idle';
  const hay = `${w.id} ${w.name}`.toLowerCase();
  if (hay.includes('openai') || hay.includes('codex')) return 'openai';
  if (hay.includes('alibaba') || hay.includes('qwen')) return 'alibaba';
  if (hay.includes('gemini')) return 'gemini';
  return 'idle';
}

function shortWalletTab(w: WalletListItem): string {
  const hay = `${w.id} ${w.name}`.toLowerCase();
  if (hay.includes('openai') || hay.includes('codex')) return 'OpenAI';
  if (hay.includes('alibaba') || hay.includes('qwen')) return 'Alibaba';
  return w.name.replace(/\s*\([^)]*\)\s*$/, '').trim() || w.name;
}

function fmtAuditTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Intl.DateTimeFormat('en-US', {
    timeZone: OWNER_TZ,
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(new Date(ms));
}

function runtimePill(state: WalletStateView | null): {
  label: string;
  tone: 'ok' | 'warn' | 'danger' | 'neutral';
} {
  if (!state) return { label: 'State unavailable', tone: 'neutral' };
  if (state.state === 'paused_by_owner') {
    return { label: 'Paused by you (manual hold)', tone: 'danger' };
  }
  if (state.state === 'parked_by_governor') {
    return { label: 'Parked by governor', tone: 'warn' };
  }
  return { label: 'Running', tone: 'ok' };
}

function draftFrom(settings: WalletSettingsView): WalletDraft {
  const bindings: Record<string, string> = {};
  for (const binding of settings.key_bindings ?? []) {
    bindings[binding.room] = binding.tenant_provider_id;
  }
  return {
    base_pct:
      settings.daily_lines?.base_pct === undefined ? '' : String(settings.daily_lines.base_pct),
    reserve_pct: settings.reserve_pct === null ? '' : String(settings.reserve_pct),
    rollover_enabled: settings.rollover_enabled,
    cross_class_pause: settings.cross_class_pause,
    bindings,
  };
}

export default function WalletSettings() {
  const [bundle, { refetch }] = createResource(async () => {
    const [wallets, keys, overrides] = await Promise.all([
      fetchWallets(),
      fetchProviderKeys(),
      fetchWalletOverrides().catch((): WalletOverridesListResult | null => null),
    ]);
    const sortedWallets = [...wallets].sort(
      (a, b) => walletSortRank(a) - walletSortRank(b) || a.name.localeCompare(b.name),
    );
    const entries: WalletEntry[] = await Promise.all(
      sortedWallets.map(async (wallet) => ({
        wallet,
        settings: await fetchWalletSettings(wallet.id),
        state: await fetchWalletState(wallet.id).catch(() => null),
        audit: await fetchWalletAudit(wallet.id),
      })),
    );
    return { wallets: sortedWallets, keys, entries, overrides };
  });

  const [walletFilter, setWalletFilter] = createSignal<string>('all');
  const [showRetired, setShowRetired] = createSignal(false);
  const [refreshing, setRefreshing] = createSignal(false);
  const [drafts, setDrafts] = createSignal<Record<string, WalletDraft>>({});
  const [expiryDrafts, setExpiryDrafts] = createSignal<Record<string, SwitchExpiryDraft>>({});
  const [saving, setSaving] = createSignal<string | null>(null);
  const [acting, setActing] = createSignal<string | null>(null);
  const [pendingAction, setPendingAction] = createSignal<PendingManualAction | null>(null);
  const [actionNote, setActionNote] = createSignal('');
  const [status, setStatus] = createSignal<{
    tone: 'ok' | 'danger';
    text: string;
    undoAuditId?: string | null;
  } | null>(null);

  createEffect(() => {
    const data = bundle();
    if (!data) return;
    setDrafts((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const entry of data.entries) {
        if (!next[entry.wallet.id]) {
          next[entry.wallet.id] = draftFrom(entry.settings);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  });

  const activeEntries = (): WalletEntry[] => {
    const all = bundle()?.entries ?? [];
    const nonRetired = all.filter((e) => !isRetiredWallet(e.wallet));
    // If a tenant only has legacy wallets (or test fixture with a single wallet),
    // show them directly rather than hiding everything.
    return nonRetired.length > 0 ? nonRetired : all;
  };

  const retiredEntries = (): WalletEntry[] => {
    const all = bundle()?.entries ?? [];
    const activeIds = new Set(activeEntries().map((e) => e.wallet.id));
    return all.filter((e) => !activeIds.has(e.wallet.id));
  };

  const visibleEntries = (): WalletEntry[] => {
    const base = showRetired() ? [...activeEntries(), ...retiredEntries()] : activeEntries();
    const filter = walletFilter();
    if (filter === 'all') return base;
    const matched = base.filter((e) => e.wallet.id === filter);
    return matched.length > 0 ? matched : base;
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await refetch();
    } finally {
      setRefreshing(false);
    }
  };

  const patchDraft = (walletId: string, patch: Partial<WalletDraft>) => {
    setDrafts((prev) => {
      const current = prev[walletId];
      if (!current) return prev;
      return { ...prev, [walletId]: { ...current, ...patch } };
    });
    setStatus(null);
  };

  const setBinding = (walletId: string, room: string, keyId: string) => {
    setDrafts((prev) => {
      const current = prev[walletId];
      if (!current) return prev;
      const bindings = { ...current.bindings };
      if (keyId) bindings[room] = keyId;
      else delete bindings[room];
      return { ...prev, [walletId]: { ...current, bindings } };
    });
    setStatus(null);
  };

  const save = async (entry: WalletEntry, keys: ProviderKeyView[]) => {
    const draft = drafts()[entry.wallet.id];
    if (!draft) return;
    setSaving(entry.wallet.id);
    setStatus(null);
    try {
      const base = draft.base_pct.trim();
      const reserve = draft.reserve_pct.trim();
      const result = await updateWalletSettings(entry.wallet.id, {
        daily_lines: {
          ...(entry.settings.daily_lines ?? {}),
          ...(base === '' ? {} : { base_pct: Number(base) }),
        },
        reserve_pct: reserve === '' ? null : Number(reserve),
        rollover_enabled: draft.rollover_enabled,
        cross_class_pause: draft.cross_class_pause,
        key_bindings: buildKeyBindings(keys, draft.bindings),
      });
      setDrafts((prev) => ({ ...prev, [entry.wallet.id]: draftFrom(result.settings) }));
      const auditId = result.audit_id ?? 'no audit row (nothing changed)';
      const rulingId = result.ruling?.id ?? 'no ruling';
      setStatus({
        tone: 'ok',
        text: `Saved — audit ${auditId} · ruling ${rulingId}.`,
      });
      await refetch();
    } catch (err) {
      setStatus({
        tone: 'danger',
        text: err instanceof Error ? err.message : 'Could not save the wallet settings.',
      });
    } finally {
      setSaving(null);
    }
  };

  const switchDraftKey = (walletId: string, switchKey: WalletOverrideSwitchKey) =>
    `${walletId}:${switchKey}`;

  const getExpiryDraft = (
    walletId: string,
    switchKey: WalletOverrideSwitchKey,
    current?: WalletOverrideView,
  ): SwitchExpiryDraft => {
    const saved = expiryDrafts()[switchDraftKey(walletId, switchKey)];
    if (saved) return saved;
    return {
      mode: current?.enabled ? current.expiry_mode : 'manual',
      customUntil: current?.expires_at ? current.expires_at.slice(0, 16) : '',
    };
  };

  const patchExpiryDraft = (
    walletId: string,
    switchKey: WalletOverrideSwitchKey,
    patch: Partial<SwitchExpiryDraft>,
    current?: WalletOverrideView,
  ) => {
    const key = switchDraftKey(walletId, switchKey);
    const prev = getExpiryDraft(walletId, switchKey, current);
    setExpiryDrafts((all) => ({ ...all, [key]: { ...prev, ...patch } }));
  };

  const runUndoOverride = async (auditId: string, fallbackDisable?: WalletOverrideView) => {
    setActing(`undo:${auditId}`);
    setStatus(null);
    try {
      const res = await undoWalletOverride(auditId);
      const label = overrideSwitchLabel(res.override.switch_key);
      const ruling = res.ruling?.id ? ` · ruling ${res.ruling.id}` : '';
      setStatus({
        tone: 'ok',
        text: res.already_reverted
          ? `${res.override.wallet_name} · ${label} was already reverted.`
          : `Reverted ${res.override.wallet_name} · ${label} to ${res.override.enabled ? 'ON' : 'OFF'}${ruling}.`,
      });
      await refetch();
    } catch (err) {
      if (fallbackDisable) {
        try {
          await setWalletOverride(fallbackDisable.wallet_id, fallbackDisable.switch_key, {
            enabled: false,
            reason: 'Cleared from active-overrides banner',
          });
          setStatus({
            tone: 'ok',
            text: `Turned off ${fallbackDisable.wallet_name} · ${overrideSwitchLabel(fallbackDisable.switch_key)}.`,
          });
          await refetch();
          return;
        } catch {
          // surface original error below
        }
      }
      setStatus({
        tone: 'danger',
        text: err instanceof Error ? err.message : 'Could not undo the override change.',
      });
    } finally {
      setActing(null);
    }
  };

  const openConfirm = (next: PendingManualAction) => {
    setPendingAction(next);
    setActionNote('');
    setStatus(null);
  };

  const confirmManualAction = async () => {
    const action = pendingAction();
    if (!action) return;
    const note = actionNote().trim() || undefined;
    setActing(action.walletId);
    setStatus(null);
    try {
      if (action.kind === 'pause') {
        const res = await pauseWallet(action.walletId, note);
        const flipped = res.keys_flipped.length
          ? res.keys_flipped.join(', ')
          : 'none (already paused)';
        const ruling = res.ruling?.id ? ` · ruling ${res.ruling.id}` : '';
        setStatus({
          tone: 'ok',
          text: `${action.displayName} paused — keys flipped OFF: ${flipped}${ruling}.`,
        });
      } else if (action.kind === 'release') {
        const res = await releaseWallet(action.walletId, note);
        const flipped = res.keys_flipped.length
          ? res.keys_flipped.join(', ')
          : 'none (already active)';
        const ruling = res.ruling?.id ? ` · ruling ${res.ruling.id}` : '';
        setStatus({
          tone: 'ok',
          text: `${action.displayName} released — keys flipped ON: ${flipped}${ruling}.`,
        });
      } else if (action.kind === 'override') {
        let expiresAt: string | null | undefined;
        if (action.nextEnabled && action.expiryMode === 'until_timestamp') {
          const parsed = new Date(action.customUntil);
          if (!action.customUntil || Number.isNaN(parsed.getTime())) {
            throw new Error('Choose a valid future date and time for custom expiry.');
          }
          expiresAt = parsed.toISOString();
        }
        const res = await setWalletOverride(action.walletId, action.switchKey, {
          enabled: action.nextEnabled,
          expiry_mode: action.nextEnabled ? action.expiryMode : 'manual',
          expires_at:
            action.nextEnabled && action.expiryMode === 'until_timestamp' ? expiresAt : null,
          reason: note,
        });
        const label = overrideSwitchLabel(action.switchKey);
        const ruling = res.ruling?.id ? ` · ruling ${res.ruling.id}` : '';
        const expiryText = res.override.enabled
          ? ` (${formatOverrideExpiry(res.override.expiry_mode, res.override.expires_at)})`
          : '';
        setStatus({
          tone: 'ok',
          text: `${action.displayName} · ${label} ${res.override.enabled ? 'ON' : 'OFF'}${expiryText}${ruling}.`,
          undoAuditId: res.undo_token,
        });
      } else {
        const res = await pauseOtherWallets(action.walletId, note);
        const pausedNames = res.paused.map((w) => w.name).join(', ') || 'none';
        const skippedNames = res.skipped.length
          ? ` · skipped: ${res.skipped.map((w) => `${w.name} (${w.why ?? 'skipped'})`).join(', ')}`
          : '';
        setStatus({
          tone: 'ok',
          text: `Kept ${res.kept_wallet.name} running — paused others: ${pausedNames}${skippedNames}.`,
        });
      }
      setPendingAction(null);
      setActionNote('');
      setActing(null);
      await refetch();
    } catch (err) {
      setStatus({
        tone: 'danger',
        text: err instanceof Error ? err.message : 'Wallet manual action failed.',
      });
    } finally {
      setActing(null);
    }
  };

  const runReleaseOthers = async () => {
    setActing('release-others');
    setStatus(null);
    try {
      const res = await releaseOtherWallets();
      const releasedNames = res.released.map((w) => w.name).join(', ') || 'none';
      const skippedNames = res.skipped.length
        ? ` · kept stopped: ${res.skipped.map((w) => w.name).join(', ')}`
        : '';
      setStatus({
        tone: 'ok',
        text: `Released pause-others stops: ${releasedNames}${skippedNames}.`,
      });
      await refetch();
    } catch (err) {
      setStatus({
        tone: 'danger',
        text: err instanceof Error ? err.message : 'Could not release paused-other wallets.',
      });
    } finally {
      setActing(null);
    }
  };

  return (
    <>
      <Title>Wallet settings · Manifest</Title>
      <div class="wc-page-header">
        <div>
          <h1>Wallet settings</h1>
          <div class="wc-breadcrumb">
            Controls, governor overrides &amp; key bindings
            <Show when={bundle()}>
              {' · '}
              {activeEntries().length} active
              <Show when={retiredEntries().length > 0}>
                {` · ${retiredEntries().length} retired`}
              </Show>
            </Show>
          </div>
        </div>

        <Show when={bundle() && (activeEntries().length > 1 || retiredEntries().length > 0)}>
          <div class="wc-header-controls">
            <div class="wc-wallet-tabs" role="tablist" aria-label="Filter wallets">
              <button
                type="button"
                role="tab"
                aria-selected={walletFilter() === 'all'}
                class={`wc-wallet-tab${walletFilter() === 'all' ? ' wc-wallet-tab--active' : ''}`}
                onClick={() => setWalletFilter('all')}
              >
                All active
              </button>
              <For each={activeEntries()}>
                {(entry) => (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={walletFilter() === entry.wallet.id}
                    class={`wc-wallet-tab${
                      walletFilter() === entry.wallet.id ? ' wc-wallet-tab--active' : ''
                    }`}
                    onClick={() => setWalletFilter(entry.wallet.id)}
                  >
                    {shortWalletTab(entry.wallet)}
                  </button>
                )}
              </For>
            </div>

            <Show when={retiredEntries().length > 0}>
              <button
                type="button"
                class={`dp-reserve-btn ${
                  showRetired() ? 'dp-reserve-btn--release' : 'dp-reserve-btn--relock'
                }`}
                onClick={() => {
                  setShowRetired((v) => !v);
                  setWalletFilter('all');
                }}
              >
                {showRetired() ? 'Hide retired' : `Show retired (${retiredEntries().length})`}
              </button>
            </Show>

            <button
              type="button"
              class="btn btn--outline"
              disabled={refreshing()}
              onClick={() => void handleRefresh()}
            >
              {refreshing() ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>
        </Show>
      </div>

      <Show
        when={bundle()}
        fallback={
          <Show
            when={!bundle.error}
            fallback={
              <div role="alert">
                <Callout tone="danger">
                  {bundle.error instanceof Error
                    ? bundle.error.message
                    : 'Could not load the wallet settings.'}
                </Callout>
              </div>
            }
          >
            <div class="wc-state" role="status">
              Loading wallet settings…
            </div>
          </Show>
        }
      >
        {(data) => {
          const stoppedVisible = () =>
            data().entries.filter(
              (e) =>
                (showRetired() ||
                  !isRetiredWallet(e.wallet) ||
                  activeEntries().length === data().entries.length) &&
                (e.state?.state === 'paused_by_owner' || e.state?.state === 'parked_by_governor'),
            );

          return (
            <>
              <Show when={status()}>
                {(note) => (
                  <div role={note().tone === 'danger' ? 'alert' : 'status'}>
                    <Callout tone={note().tone === 'danger' ? 'danger' : 'info'}>
                      <div class="wc-status-bar">
                        <span>{note().text}</span>
                        <Show when={note().undoAuditId}>
                          {(auditId) => (
                            <button
                              type="button"
                              class="pq-btn"
                              disabled={acting() !== null}
                              onClick={() => void runUndoOverride(auditId())}
                            >
                              {acting() === `undo:${auditId()}` ? 'Undoing…' : 'Undo'}
                            </button>
                          )}
                        </Show>
                      </div>
                    </Callout>
                  </div>
                )}
              </Show>

              <Show when={(data().overrides?.active_count ?? 0) > 0 || stoppedVisible().length > 0}>
                <div
                  class="wc-override-banner ws-banner"
                  role="region"
                  aria-label="Active overrides and wallet stops"
                >
                  <div class="wc-override-banner__text">
                    <Show when={(data().overrides?.active_count ?? 0) > 0}>
                      <div>
                        <strong>Active overrides ({data().overrides!.active_count}):</strong>
                        <div class="wc-override-banner__items">
                          <For each={data().overrides!.active}>
                            {(item) => (
                              <span class="wc-override-chip">
                                <span>
                                  {item.wallet_name} · {overrideSwitchLabel(item.switch_key)} (
                                  {formatOverrideExpiry(item.expiry_mode, item.expires_at)})
                                </span>
                                <button
                                  type="button"
                                  class="pq-btn"
                                  disabled={acting() !== null}
                                  onClick={() => {
                                    if (item.last_audit_id) {
                                      void runUndoOverride(item.last_audit_id, item);
                                    } else {
                                      openConfirm({
                                        kind: 'override',
                                        walletId: item.wallet_id,
                                        displayName: item.wallet_name,
                                        switchKey: item.switch_key,
                                        nextEnabled: false,
                                        expiryMode: 'manual',
                                        customUntil: '',
                                      });
                                    }
                                  }}
                                >
                                  {item.last_audit_id ? 'Undo' : 'Turn off'}
                                </button>
                              </span>
                            )}
                          </For>
                        </div>
                      </div>
                    </Show>
                    <Show when={stoppedVisible().length > 0}>
                      <div class="ws-banner__stops">
                        <strong>Active wallet stops:</strong>{' '}
                        {stoppedVisible()
                          .map(
                            (e) =>
                              `${e.wallet.name} (${
                                e.state?.state === 'paused_by_owner'
                                  ? 'paused by you'
                                  : 'parked by governor'
                              })`,
                          )
                          .join(' · ')}
                      </div>
                    </Show>
                  </div>
                  <Show when={data().entries.some((e) => e.state?.state === 'paused_by_owner')}>
                    <button
                      type="button"
                      class="pq-btn"
                      disabled={acting() !== null}
                      onClick={() => void runReleaseOthers()}
                    >
                      {acting() === 'release-others' ? 'Releasing…' : 'Release pause-others'}
                    </button>
                  </Show>
                </div>
              </Show>

              <Show
                when={visibleEntries().length > 0}
                fallback={
                  <div class="wc-state" role="status">
                    No wallets yet. Create one in the Wallets page and it will appear here.
                  </div>
                }
              >
                <div class="ws-list">
                  <For each={visibleEntries()}>
                    {(entry) => {
                      const draft = () => drafts()[entry.wallet.id];
                      const displayName = () =>
                        walletDisplayName(
                          entry.wallet.name,
                          entry.wallet.member_keys?.[0]?.provider ?? undefined,
                        );
                      const rooms = () =>
                        bindingRooms(data().keys, entry.settings.key_bindings ?? []);
                      const retired = () =>
                        isRetiredWallet(entry.wallet) &&
                        activeEntries().length < data().entries.length;
                      const boundSummary = () =>
                        (entry.wallet.member_keys ?? [])
                          .map((k) => `${k.label} (${k.provider})`)
                          .join(', ');

                      return (
                        <section
                          class={`dp-card dp-card--${walletPalette(entry.wallet, entry.state)} ws-card${
                            retired() ? ' ws-card--retired' : ''
                          }`}
                          aria-labelledby={`wallet-${entry.wallet.id}`}
                        >
                          <div class="dp-card__stripe" aria-hidden="true" />
                          <div class="dp-card__body ws-card__body">
                            {/* Header: Wallet identity + live state pill + manual Pause/Release actions */}
                            <header
                              class="ws-card__head"
                              role="region"
                              aria-label={`Manual controls for ${displayName()}`}
                            >
                              <div class="ws-card__id">
                                <div class="ws-card__title-row">
                                  <h2 class="ws-card__title" id={`wallet-${entry.wallet.id}`}>
                                    {displayName()}
                                  </h2>
                                  <Pill tone={runtimePill(entry.state).tone}>
                                    {runtimePill(entry.state).label}
                                  </Pill>
                                  <Show when={retired()}>
                                    <span class="dp-chip dp-chip--muted">Retired</span>
                                  </Show>
                                </div>
                                <div class="ws-card__meta">
                                  <Show when={boundSummary()}>
                                    <span>Keys: {boundSummary()}</span>
                                  </Show>
                                  <Show when={entry.state?.last_intent}>
                                    {(intent) => (
                                      <span>
                                        {' · '}last intent: {intent().action} (
                                        {fmtAuditTime(intent().at)})
                                      </span>
                                    )}
                                  </Show>
                                </div>
                              </div>

                              <div class="ws-card__actions">
                                <Show
                                  when={entry.state?.state === 'paused_by_owner'}
                                  fallback={
                                    <button
                                      type="button"
                                      class="pq-btn wc-btn--danger"
                                      disabled={acting() !== null}
                                      onClick={() =>
                                        openConfirm({
                                          kind: 'pause',
                                          walletId: entry.wallet.id,
                                          displayName: displayName(),
                                        })
                                      }
                                    >
                                      Pause wallet
                                    </button>
                                  }
                                >
                                  <button
                                    type="button"
                                    class="pq-btn pq-btn--primary"
                                    disabled={acting() !== null}
                                    onClick={() =>
                                      openConfirm({
                                        kind: 'release',
                                        walletId: entry.wallet.id,
                                        displayName: displayName(),
                                      })
                                    }
                                  >
                                    Release wallet
                                  </button>
                                </Show>
                                <button
                                  type="button"
                                  class="pq-btn"
                                  disabled={acting() !== null}
                                  onClick={() =>
                                    openConfirm({
                                      kind: 'pause-others',
                                      walletId: entry.wallet.id,
                                      displayName: displayName(),
                                    })
                                  }
                                >
                                  Pause other wallets
                                </button>
                              </div>
                            </header>

                            {/* Inline confirmation dialog */}
                            <Show when={pendingAction()?.walletId === entry.wallet.id}>
                              {(() => {
                                const act = pendingAction()!;
                                const explanation =
                                  act.kind === 'pause'
                                    ? 'Flips governed keys OFF immediately ([park-reason=manual]). Custom-tier fallback takes over; an owner-paused wallet is never auto-released until you click Release.'
                                    : act.kind === 'release'
                                      ? 'Turns governed keys back ON and writes a resume intent. Governor budget and 5-hour caps still enforce from the next tick.'
                                      : act.kind === 'override'
                                        ? `${act.nextEnabled ? 'Enable' : 'Disable'} "${overrideSwitchLabel(act.switchKey)}" for ${act.displayName}${
                                            act.nextEnabled
                                              ? ` (${
                                                  act.expiryMode === 'manual'
                                                    ? 'until you turn it off'
                                                    : act.expiryMode === 'next_curfew'
                                                      ? 'until next curfew 00:30 AST'
                                                      : `until ${act.customUntil || 'selected time'}`
                                                })`
                                              : ''
                                          }. Audited with a minted ruling and 1-click Undo.${
                                            act.nextEnabled &&
                                            OVERRIDE_SWITCH_META[act.switchKey].caution
                                              ? ` ${OVERRIDE_SWITCH_META[act.switchKey].caution}`
                                              : ''
                                          }`
                                        : `Pauses every other active wallet while keeping ${act.displayName} running. Wallets with an armed drain switch are skipped.`;
                                const confirmLabel =
                                  act.kind === 'pause'
                                    ? 'Confirm pause'
                                    : act.kind === 'release'
                                      ? 'Confirm release'
                                      : act.kind === 'override'
                                        ? `Confirm ${act.nextEnabled ? 'enable' : 'disable'}`
                                        : 'Confirm pause others';
                                return (
                                  <div
                                    class="wc-confirm-box ws-confirm"
                                    role="alertdialog"
                                    aria-label={confirmLabel}
                                  >
                                    <p class="wc-confirm-box__text">{explanation}</p>
                                    <div class="wc-confirm-box__row">
                                      <input
                                        type="text"
                                        class="wc-input"
                                        placeholder="Optional reason / note (logged to audit)"
                                        aria-label="Manual action note"
                                        value={actionNote()}
                                        onInput={(e) => setActionNote(e.currentTarget.value)}
                                      />
                                      <button
                                        type="button"
                                        class={
                                          act.kind === 'release' ||
                                          (act.kind === 'override' && !act.nextEnabled)
                                            ? 'pq-btn pq-btn--primary'
                                            : 'pq-btn wc-btn--danger'
                                        }
                                        disabled={acting() !== null}
                                        onClick={() => void confirmManualAction()}
                                      >
                                        {acting() === entry.wallet.id ? 'Applying…' : confirmLabel}
                                      </button>
                                      <button
                                        type="button"
                                        class="pq-btn"
                                        disabled={acting() !== null}
                                        onClick={() => setPendingAction(null)}
                                      >
                                        Cancel
                                      </button>
                                    </div>
                                  </div>
                                );
                              })()}
                            </Show>

                            {/* Section 1: Governor override switches (compact 2x2 grid) */}
                            <div
                              class="ws-section"
                              role="region"
                              aria-label={`Governor override switches for ${displayName()}`}
                            >
                              <div class="ws-section__head">
                                <h3>Governor override switches</h3>
                                <span class="ws-section__sub">
                                  audited · timed expiry · 1-click undo
                                </span>
                              </div>
                              <div class="ws-switches-grid">
                                <For each={visibleSwitchesForWallet(entry.wallet)}>
                                  {(switchKey) => {
                                    const walletGroup = () =>
                                      data().overrides?.wallets.find(
                                        (w) => w.wallet_id === entry.wallet.id,
                                      );
                                    const current = () => walletGroup()?.switches[switchKey];
                                    const isOn = () => current()?.enabled === true;
                                    const meta = OVERRIDE_SWITCH_META[switchKey];
                                    const expDraft = () =>
                                      getExpiryDraft(entry.wallet.id, switchKey, current());
                                    return (
                                      <div
                                        class={`ws-switch-tile${
                                          isOn() ? ' ws-switch-tile--active' : ''
                                        }`}
                                      >
                                        <div class="ws-switch-tile__top">
                                          <span class="ws-switch-tile__title">{meta.title}</span>
                                          <Pill tone={isOn() ? 'warn' : 'neutral'}>
                                            {isOn() ? 'ON' : 'OFF'}
                                          </Pill>
                                        </div>
                                        <p class="ws-switch-tile__desc">{meta.description}</p>
                                        <Show when={isOn()}>
                                          <div class="ws-switch-tile__expiry-note">
                                            Active{' '}
                                            {formatOverrideExpiry(
                                              current()!.expiry_mode,
                                              current()!.expires_at,
                                            )}
                                          </div>
                                        </Show>
                                        <div class="ws-switch-tile__footer">
                                          <label
                                            class="sr-only"
                                            for={`expiry-${entry.wallet.id}-${switchKey}`}
                                          >
                                            Expiry
                                          </label>
                                          <select
                                            id={`expiry-${entry.wallet.id}-${switchKey}`}
                                            class="wc-input ws-switch-tile__select"
                                            value={expDraft().mode}
                                            disabled={acting() !== null}
                                            onChange={(e) =>
                                              patchExpiryDraft(
                                                entry.wallet.id,
                                                switchKey,
                                                {
                                                  mode: e.currentTarget
                                                    .value as WalletOverrideExpiryMode,
                                                },
                                                current(),
                                              )
                                            }
                                          >
                                            <option value="manual">Until turned off</option>
                                            <option value="next_curfew">
                                              Until curfew (00:30 AST)
                                            </option>
                                            <option value="until_timestamp">Custom time…</option>
                                          </select>
                                          <button
                                            type="button"
                                            class={isOn() ? 'pq-btn' : 'pq-btn pq-btn--primary'}
                                            disabled={acting() !== null}
                                            onClick={() =>
                                              openConfirm({
                                                kind: 'override',
                                                walletId: entry.wallet.id,
                                                displayName: displayName(),
                                                switchKey,
                                                nextEnabled: !isOn(),
                                                expiryMode: expDraft().mode,
                                                customUntil: expDraft().customUntil,
                                              })
                                            }
                                          >
                                            {isOn()
                                              ? `Turn off ${meta.title}`
                                              : `Turn on ${meta.title}`}
                                          </button>
                                        </div>
                                        <Show when={expDraft().mode === 'until_timestamp'}>
                                          <input
                                            type="datetime-local"
                                            class="wc-input ws-switch-tile__datetime"
                                            aria-label={`Custom expiry for ${meta.title}`}
                                            value={expDraft().customUntil}
                                            disabled={acting() !== null}
                                            onInput={(e) =>
                                              patchExpiryDraft(
                                                entry.wallet.id,
                                                switchKey,
                                                { customUntil: e.currentTarget.value },
                                                current(),
                                              )
                                            }
                                          />
                                        </Show>
                                      </div>
                                    );
                                  }}
                                </For>
                              </div>
                            </div>

                            {/* Section 2: Clean 2-column configuration (Daily Rules + Key Bindings) */}
                            <div class="ws-config-grid">
                              <div class="ws-subpanel">
                                <div class="ws-section__head">
                                  <h3>Daily ration &amp; rules</h3>
                                  <span class="ws-section__sub">governor defaults if blank</span>
                                </div>

                                <div class="ws-input-pair">
                                  <div class="ws-field">
                                    <label class="wc-field__label" for={`base-${entry.wallet.id}`}>
                                      Daily base (%)
                                    </label>
                                    <input
                                      id={`base-${entry.wallet.id}`}
                                      class="wc-input"
                                      inputmode="decimal"
                                      type="text"
                                      placeholder="Governor default"
                                      value={draft()?.base_pct ?? ''}
                                      aria-describedby={`base-hint-${entry.wallet.id}`}
                                      onInput={(e) =>
                                        patchDraft(entry.wallet.id, {
                                          base_pct: e.currentTarget.value,
                                        })
                                      }
                                    />
                                    <span
                                      class="wc-field__hint"
                                      id={`base-hint-${entry.wallet.id}`}
                                    >
                                      % of pool per ration day.
                                    </span>
                                  </div>

                                  <div class="ws-field">
                                    <label
                                      class="wc-field__label"
                                      for={`reserve-${entry.wallet.id}`}
                                    >
                                      Reserve (%)
                                    </label>
                                    <input
                                      id={`reserve-${entry.wallet.id}`}
                                      class="wc-input"
                                      inputmode="decimal"
                                      type="text"
                                      placeholder="Governor default"
                                      value={draft()?.reserve_pct ?? ''}
                                      aria-describedby={`reserve-hint-${entry.wallet.id}`}
                                      onInput={(e) =>
                                        patchDraft(entry.wallet.id, {
                                          reserve_pct: e.currentTarget.value,
                                        })
                                      }
                                    />
                                    <span
                                      class="wc-field__hint"
                                      id={`reserve-hint-${entry.wallet.id}`}
                                    >
                                      Held back (0–100); empty = governor.
                                    </span>
                                  </div>
                                </div>

                                <div class="ws-checkboxes">
                                  <div
                                    class="ws-check-row"
                                    role="group"
                                    aria-labelledby={`rollover-label-${entry.wallet.id}`}
                                  >
                                    <span class="sr-only" id={`rollover-label-${entry.wallet.id}`}>
                                      Rollover
                                    </span>
                                    <label
                                      class="ws-check-label"
                                      for={`rollover-${entry.wallet.id}`}
                                    >
                                      <input
                                        id={`rollover-${entry.wallet.id}`}
                                        type="checkbox"
                                        checked={draft()?.rollover_enabled ?? false}
                                        onChange={(e) =>
                                          patchDraft(entry.wallet.id, {
                                            rollover_enabled: e.currentTarget.checked,
                                          })
                                        }
                                      />
                                      <span>
                                        <strong>Rollover</strong> — replay completed-day surplus
                                      </span>
                                    </label>
                                  </div>

                                  <div
                                    class="ws-check-row"
                                    role="group"
                                    aria-labelledby={`pause-label-${entry.wallet.id}`}
                                  >
                                    <span class="sr-only" id={`pause-label-${entry.wallet.id}`}>
                                      Cross-class pause
                                    </span>
                                    <label class="ws-check-label" for={`pause-${entry.wallet.id}`}>
                                      <input
                                        id={`pause-${entry.wallet.id}`}
                                        type="checkbox"
                                        checked={draft()?.cross_class_pause ?? false}
                                        onChange={(e) =>
                                          patchDraft(entry.wallet.id, {
                                            cross_class_pause: e.currentTarget.checked,
                                          })
                                        }
                                      />
                                      <span>
                                        <strong>Cross-class pause</strong> — pause whole provider
                                        class
                                      </span>
                                    </label>
                                  </div>
                                </div>

                                <div class="ws-save-bar">
                                  <button
                                    class="btn btn--primary"
                                    type="button"
                                    disabled={saving() === entry.wallet.id}
                                    onClick={() => void save(entry, data().keys)}
                                  >
                                    {saving() === entry.wallet.id
                                      ? 'Saving…'
                                      : 'Save & mint ruling'}
                                  </button>
                                  <span class="ws-section__sub">
                                    Saves rules &amp; key bindings together
                                  </span>
                                </div>
                              </div>

                              <div class="ws-subpanel" aria-labelledby={`keys-${entry.wallet.id}`}>
                                <div class="ws-section__head">
                                  <h3 id={`keys-${entry.wallet.id}`}>Key bindings</h3>
                                  <span class="ws-section__sub">registered key per room</span>
                                </div>

                                <Show
                                  when={rooms().length > 0}
                                  fallback={
                                    <div class="wc-state" role="status">
                                      No registered keys to bind.
                                    </div>
                                  }
                                >
                                  <div class="ws-bindings-list">
                                    <For each={rooms()}>
                                      {(room) => {
                                        const options = () => keysForRoom(data().keys, room);
                                        const selected = () => draft()?.bindings[room] ?? '';
                                        const boundLabel = () =>
                                          entry.settings.key_bindings?.find((b) => b.room === room)
                                            ?.label ?? 'not bound';
                                        return (
                                          <div class="ws-binding-row">
                                            <div class="ws-binding-row__head">
                                              <label
                                                class="wc-field__label"
                                                for={`binding-${entry.wallet.id}-${room}`}
                                              >
                                                {room} room
                                              </label>
                                              <span
                                                class="ws-binding-row__current"
                                                id={`binding-hint-${entry.wallet.id}-${room}`}
                                              >
                                                Current: {boundLabel()}
                                              </span>
                                            </div>
                                            <select
                                              id={`binding-${entry.wallet.id}-${room}`}
                                              class="wc-input"
                                              value={selected()}
                                              aria-describedby={`binding-hint-${entry.wallet.id}-${room}`}
                                              onChange={(e) =>
                                                setBinding(
                                                  entry.wallet.id,
                                                  room,
                                                  e.currentTarget.value,
                                                )
                                              }
                                            >
                                              <option value="">— no key —</option>
                                              <For each={options()}>
                                                {(key) => (
                                                  <option value={key.id}>
                                                    {key.label} · {key.provider}
                                                    {key.bound_wallet_id
                                                      ? ' (bound elsewhere)'
                                                      : ''}
                                                  </option>
                                                )}
                                              </For>
                                            </select>
                                          </div>
                                        );
                                      }}
                                    </For>
                                  </div>
                                </Show>
                              </div>
                            </div>

                            {/* Section 3: Collapsible Audit & Rulings trail */}
                            <details
                              class="ws-audit"
                              open={entry.audit.length > 0 && entry.audit.length <= 4}
                              aria-labelledby={`audit-${entry.wallet.id}`}
                            >
                              <summary class="ws-audit__summary" id={`audit-${entry.wallet.id}`}>
                                <span>
                                  Audit &amp; rulings{' '}
                                  <span class="ws-section__sub">
                                    ({entry.audit.length} server-written)
                                  </span>
                                </span>
                                <Show when={entry.audit[0]?.ruling_id}>
                                  <span class="wc-ruling-chip">{entry.audit[0].ruling_id}</span>
                                </Show>
                              </summary>
                              <Show
                                when={entry.audit.length > 0}
                                fallback={
                                  <div class="wc-state" role="status">
                                    No audit rows yet.
                                  </div>
                                }
                              >
                                <div class="wc-trail ws-audit__trail">
                                  <For each={entry.audit}>
                                    {(row) => (
                                      <div class="wc-trail__row">
                                        <span class="wc-trail__time">
                                          {fmtAuditTime(row.created_at)}
                                        </span>
                                        <div class="wc-trail__body">
                                          <span>{row.action}</span>
                                          <Show when={row.ruling_id}>
                                            <span class="wc-ruling-chip">{row.ruling_id}</span>
                                          </Show>
                                        </div>
                                      </div>
                                    )}
                                  </For>
                                </div>
                              </Show>
                            </details>
                          </div>
                        </section>
                      );
                    }}
                  </For>
                </div>
              </Show>
            </>
          );
        }}
      </Show>
    </>
  );
}
