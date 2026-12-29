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
 * Every number on this page comes from the live API. There is no demo payload
 * and no client-side arithmetic: the daily line, the reserve, the rollover and
 * cross-class rules and the key bindings are read from
 * `GET /wallets/:id/settings` and written back with `PUT /wallets/:id/settings`.
 *
 * The server owns the consequences of a save: it validates the patch, writes
 * the audit row and auto-mints a decisions-ledger ruling. This page shows the
 * returned audit id and ruling id and then re-reads the audit trail, so the
 * owner sees the row the server actually wrote — never an optimistic guess.
 */

/** The editable draft of one wallet. */
interface WalletDraft {
  /** Daily base line (%), free text so an empty field stays empty. */
  base_pct: string;
  /** Owner reserve (%), empty = the governor's own reserve. */
  reserve_pct: string;
  rollover_enabled: boolean;
  cross_class_pause: boolean;
  /** room → the registered key id serving that room. */
  bindings: Record<string, string>;
}

/** One wallet with its settings, runtime state, and audit trail. */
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
  exempt_curfew: {
    title: 'Exempt from curfew',
    description: 'Keep this wallet running through overnight curfew (00:30–06:05 SDQ).',
  },
  exempt_daily_quota: {
    title: 'Exempt from daily quota',
    description: 'Remove the daily ration cap for this wallet (5-hour window pace still holds).',
  },
  bypass_peak_hours: {
    title: 'Bypass Peak Hours',
    description: 'Keep this wallet drawing during peak-hour throttle windows (20:00–10:00 AST).',
  },
  ignore_5h_pace: {
    title: 'Ignore 5-hour pace',
    description: 'Allow burning into the 5-hour safety tail (hard provider 429 cap still binds).',
    caution:
      'Caution: ignoring 5-hour pace can burn the 5-hour window down to the provider hard limit and trigger rate-limit stops.',
  },
};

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
    const entries: WalletEntry[] = await Promise.all(
      wallets.map(async (wallet) => ({
        wallet,
        settings: await fetchWalletSettings(wallet.id),
        state: await fetchWalletState(wallet.id).catch(() => null),
        audit: await fetchWalletAudit(wallet.id),
      })),
    );
    return { wallets, keys, entries, overrides };
  });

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

  // Seed a draft per wallet the first time its settings arrive, and re-seed
  // after a save (the server's own values win over the draft).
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
      // The server's own sentence, verbatim.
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
          <div class="wc-breadcrumb">Wallets / Rules &amp; key bindings</div>
        </div>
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
        {(data) => (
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

            <Show
              when={
                (data().overrides?.active_count ?? 0) > 0 ||
                data().entries.some(
                  (e) =>
                    e.state?.state === 'paused_by_owner' || e.state?.state === 'parked_by_governor',
                )
              }
            >
              <div
                class="wc-override-banner"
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
                  <Show
                    when={data().entries.some(
                      (e) =>
                        e.state?.state === 'paused_by_owner' ||
                        e.state?.state === 'parked_by_governor',
                    )}
                  >
                    <div>
                      <strong>Active wallet stops:</strong>{' '}
                      {data()
                        .entries.filter(
                          (e) =>
                            e.state?.state === 'paused_by_owner' ||
                            e.state?.state === 'parked_by_governor',
                        )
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
              when={data().entries.length > 0}
              fallback={
                <div class="wc-state" role="status">
                  No wallets yet. Create one in the Wallets page and it will appear here.
                </div>
              }
            >
              <For each={data().entries}>
                {(entry) => {
                  const draft = () => drafts()[entry.wallet.id];
                  const displayName = () =>
                    walletDisplayName(
                      entry.wallet.name,
                      entry.wallet.member_keys?.[0]?.provider ?? undefined,
                    );
                  const rooms = () => bindingRooms(data().keys, entry.settings.key_bindings ?? []);
                  return (
                    <section class="wc-panel" aria-labelledby={`wallet-${entry.wallet.id}`}>
                      <div class="wc-panel__title" id={`wallet-${entry.wallet.id}`}>
                        {displayName()}{' '}
                        <span class="sub">daily line · reserve · rules · key bindings</span>
                      </div>

                      <div
                        class="wc-manual-bar"
                        role="region"
                        aria-label={`Manual controls for ${displayName()}`}
                      >
                        <div class="wc-manual-bar__status">
                          <Pill tone={runtimePill(entry.state).tone}>
                            {runtimePill(entry.state).label}
                          </Pill>
                          <Show when={entry.state?.last_intent}>
                            {(intent) => (
                              <span class="wc-note">
                                last intent: {intent().action} ({intent().at})
                              </span>
                            )}
                          </Show>
                        </div>
                        <div class="wc-manual-bar__actions">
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
                      </div>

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
                                      act.nextEnabled && OVERRIDE_SWITCH_META[act.switchKey].caution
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
                              class="wc-confirm-box"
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

                      <div
                        class="wc-switches-section"
                        role="region"
                        aria-label={`Governor override switches for ${displayName()}`}
                      >
                        <div class="wc-panel__title">
                          Governor override switches{' '}
                          <span class="sub">owner-only · expiry · audited · 1-click undo</span>
                        </div>
                        <div class="wc-switches-grid">
                          <For each={WALLET_OVERRIDE_SWITCHES}>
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
                                  class={`wc-switch-card${isOn() ? ' wc-switch-card--active' : ''}`}
                                >
                                  <div class="wc-switch-card__head">
                                    <span class="wc-switch-card__title">{meta.title}</span>
                                    <Pill tone={isOn() ? 'warn' : 'neutral'}>
                                      {isOn() ? 'ON' : 'OFF'}
                                    </Pill>
                                  </div>
                                  <span class="wc-field__hint">{meta.description}</span>
                                  <Show when={isOn()}>
                                    <span class="wc-note">
                                      Active{' '}
                                      {formatOverrideExpiry(
                                        current()!.expiry_mode,
                                        current()!.expires_at,
                                      )}
                                    </span>
                                  </Show>
                                  <div class="wc-switch-card__controls">
                                    <label
                                      class="wc-field__label"
                                      for={`expiry-${entry.wallet.id}-${switchKey}`}
                                    >
                                      Expiry
                                    </label>
                                    <select
                                      id={`expiry-${entry.wallet.id}-${switchKey}`}
                                      class="wc-input"
                                      value={expDraft().mode}
                                      disabled={acting() !== null}
                                      onChange={(e) =>
                                        patchExpiryDraft(
                                          entry.wallet.id,
                                          switchKey,
                                          {
                                            mode: e.currentTarget.value as WalletOverrideExpiryMode,
                                          },
                                          current(),
                                        )
                                      }
                                    >
                                      <option value="manual">Until I turn it off</option>
                                      <option value="next_curfew">
                                        Until next curfew (00:30 AST)
                                      </option>
                                      <option value="until_timestamp">Custom timestamp</option>
                                    </select>
                                    <Show when={expDraft().mode === 'until_timestamp'}>
                                      <input
                                        type="datetime-local"
                                        class="wc-input"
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
                                    <button
                                      type="button"
                                      class={isOn() ? 'pq-btn' : 'pq-btn pq-btn--primary'}
                                      title={meta.description}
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
                                      {isOn() ? `Turn off ${meta.title}` : `Turn on ${meta.title}`}
                                    </button>
                                  </div>
                                </div>
                              );
                            }}
                          </For>
                        </div>
                      </div>

                      <div class="wc-budget-line__grid">
                        <div>
                          <label class="wc-field__label" for={`base-${entry.wallet.id}`}>
                            Daily base (%)
                          </label>
                          <input
                            id={`base-${entry.wallet.id}`}
                            class="wc-input"
                            inputmode="decimal"
                            type="text"
                            value={draft()?.base_pct ?? ''}
                            aria-describedby={`base-hint-${entry.wallet.id}`}
                            onInput={(e) =>
                              patchDraft(entry.wallet.id, { base_pct: e.currentTarget.value })
                            }
                          />
                          <span class="wc-field__hint" id={`base-hint-${entry.wallet.id}`}>
                            % of the weekly pool allowed per ration day. Empty leaves the server
                            value.
                          </span>
                        </div>

                        <div>
                          <label class="wc-field__label" for={`reserve-${entry.wallet.id}`}>
                            Reserve (%)
                          </label>
                          <input
                            id={`reserve-${entry.wallet.id}`}
                            class="wc-input"
                            inputmode="decimal"
                            type="text"
                            value={draft()?.reserve_pct ?? ''}
                            aria-describedby={`reserve-hint-${entry.wallet.id}`}
                            onInput={(e) =>
                              patchDraft(entry.wallet.id, { reserve_pct: e.currentTarget.value })
                            }
                          />
                          <span class="wc-field__hint" id={`reserve-hint-${entry.wallet.id}`}>
                            Kept back for this wallet (0–100). Empty = the governor's own reserve.
                          </span>
                        </div>

                        <div>
                          <span class="wc-field__label" id={`rollover-label-${entry.wallet.id}`}>
                            Rollover
                          </span>
                          <div role="group" aria-labelledby={`rollover-label-${entry.wallet.id}`}>
                            <label class="wc-field__label" for={`rollover-${entry.wallet.id}`}>
                              <input
                                id={`rollover-${entry.wallet.id}`}
                                type="checkbox"
                                checked={draft()?.rollover_enabled ?? false}
                                onChange={(e) =>
                                  patchDraft(entry.wallet.id, {
                                    rollover_enabled: e.currentTarget.checked,
                                  })
                                }
                              />{' '}
                              Replay completed-day surplus
                            </label>
                            <span class="wc-field__hint">
                              When off, yesterday's surplus is not replayed into the next day.
                            </span>
                          </div>
                        </div>

                        <div>
                          <span class="wc-field__label" id={`pause-label-${entry.wallet.id}`}>
                            Cross-class pause
                          </span>
                          <div role="group" aria-labelledby={`pause-label-${entry.wallet.id}`}>
                            <label class="wc-field__label" for={`pause-${entry.wallet.id}`}>
                              <input
                                id={`pause-${entry.wallet.id}`}
                                type="checkbox"
                                checked={draft()?.cross_class_pause ?? false}
                                onChange={(e) =>
                                  patchDraft(entry.wallet.id, {
                                    cross_class_pause: e.currentTarget.checked,
                                  })
                                }
                              />{' '}
                              Pause the whole provider class
                            </label>
                            <span class="wc-field__hint">
                              When on, pausing this wallet also pauses its class.
                            </span>
                          </div>
                        </div>

                        <div>
                          <span class="wc-field__label">Save</span>
                          <button
                            class="btn btn--primary"
                            type="button"
                            disabled={saving() === entry.wallet.id}
                            onClick={() => void save(entry, data().keys)}
                          >
                            {saving() === entry.wallet.id ? 'Saving…' : 'Save & mint ruling'}
                          </button>
                          <span class="wc-field__hint">
                            Writes an audit row and mints a decisions-ledger ruling.
                          </span>
                        </div>
                      </div>

                      <div class="wc-panel" aria-labelledby={`keys-${entry.wallet.id}`}>
                        <div class="wc-panel__title" id={`keys-${entry.wallet.id}`}>
                          Key bindings{' '}
                          <span class="sub">which registered key serves each room</span>
                        </div>
                        <Show
                          when={rooms().length > 0}
                          fallback={
                            <div class="wc-state" role="status">
                              No registered keys to bind.
                            </div>
                          }
                        >
                          <For each={rooms()}>
                            {(room) => {
                              const options = () => keysForRoom(data().keys, room);
                              const selected = () => draft()?.bindings[room] ?? '';
                              const boundLabel = () =>
                                entry.settings.key_bindings?.find((b) => b.room === room)?.label ??
                                'not bound';
                              return (
                                <div>
                                  <label
                                    class="wc-field__label"
                                    for={`binding-${entry.wallet.id}-${room}`}
                                  >
                                    {room} room
                                  </label>
                                  <select
                                    id={`binding-${entry.wallet.id}-${room}`}
                                    class="wc-input"
                                    value={selected()}
                                    aria-describedby={`binding-hint-${entry.wallet.id}-${room}`}
                                    onChange={(e) =>
                                      setBinding(entry.wallet.id, room, e.currentTarget.value)
                                    }
                                  >
                                    <option value="">— no key —</option>
                                    <For each={options()}>
                                      {(key) => (
                                        <option value={key.id}>
                                          {key.label} · {key.provider}
                                          {key.bound_wallet_id ? ' (bound elsewhere)' : ''}
                                        </option>
                                      )}
                                    </For>
                                  </select>
                                  <span
                                    class="wc-field__hint"
                                    id={`binding-hint-${entry.wallet.id}-${room}`}
                                  >
                                    Currently {boundLabel()}. Saving replaces this wallet's keys
                                    with exactly the ones selected here.
                                  </span>
                                </div>
                              );
                            }}
                          </For>
                        </Show>
                      </div>

                      <div class="wc-panel" aria-labelledby={`audit-${entry.wallet.id}`}>
                        <div class="wc-panel__title" id={`audit-${entry.wallet.id}`}>
                          Audit &amp; rulings <span class="sub">server-written</span>
                        </div>
                        <Show
                          when={entry.audit.length > 0}
                          fallback={
                            <div class="wc-state" role="status">
                              No audit rows yet.
                            </div>
                          }
                        >
                          <div class="wc-trail">
                            <For each={entry.audit}>
                              {(row) => (
                                <div class="wc-trail__row">
                                  <span class="wc-trail__time">{row.created_at}</span>
                                  <div class="wc-trail__body">
                                    {row.action}
                                    <Show when={row.ruling_id}>
                                      <span class="wc-ruling-chip">{row.ruling_id}</span>
                                    </Show>
                                  </div>
                                </div>
                              )}
                            </For>
                          </div>
                        </Show>
                        <p class="wc-note">
                          <Pill tone="neutral">
                            {entry.settings.rollover_enabled ? 'rollover on' : 'rollover off'}
                          </Pill>{' '}
                          <Pill tone="neutral">
                            {entry.settings.cross_class_pause
                              ? 'cross-class pause on'
                              : 'cross-class pause off'}
                          </Pill>
                          {entry.settings.updated_at ? (
                            <span class="wc-note"> · last change {entry.settings.updated_at}</span>
                          ) : null}
                        </p>
                      </div>
                    </section>
                  );
                }}
              </For>
            </Show>
          </>
        )}
      </Show>
    </>
  );
}
