import { For, Show, createEffect, createResource, createSignal } from 'solid-js';
import { Title } from '@solidjs/meta';
import {
  buildKeyBindings,
  bindingRooms,
  fetchProviderKeys,
  fetchWalletAudit,
  fetchWalletSettings,
  fetchWalletState,
  fetchWallets,
  keysForRoom,
  pauseOtherWallets,
  pauseWallet,
  releaseOtherWallets,
  releaseWallet,
  updateWalletSettings,
  type ProviderKeyView,
  type WalletAuditRow,
  type WalletListItem,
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
  | { kind: 'pause-others'; walletId: string; displayName: string };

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
    const [wallets, keys] = await Promise.all([fetchWallets(), fetchProviderKeys()]);
    const entries: WalletEntry[] = await Promise.all(
      wallets.map(async (wallet) => ({
        wallet,
        settings: await fetchWalletSettings(wallet.id),
        state: await fetchWalletState(wallet.id).catch(() => null),
        audit: await fetchWalletAudit(wallet.id),
      })),
    );
    return { wallets, keys, entries };
  });

  const [drafts, setDrafts] = createSignal<Record<string, WalletDraft>>({});
  const [saving, setSaving] = createSignal<string | null>(null);
  const [acting, setActing] = createSignal<string | null>(null);
  const [pendingAction, setPendingAction] = createSignal<PendingManualAction | null>(null);
  const [actionNote, setActionNote] = createSignal('');
  const [status, setStatus] = createSignal<{ tone: 'ok' | 'danger'; text: string } | null>(null);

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
        const flipped = res.keys_flipped.length ? res.keys_flipped.join(', ') : 'none (already paused)';
        const ruling = res.ruling?.id ? ` · ruling ${res.ruling.id}` : '';
        setStatus({
          tone: 'ok',
          text: `${action.displayName} paused — keys flipped OFF: ${flipped}${ruling}.`,
        });
      } else if (action.kind === 'release') {
        const res = await releaseWallet(action.walletId, note);
        const flipped = res.keys_flipped.length ? res.keys_flipped.join(', ') : 'none (already active)';
        const ruling = res.ruling?.id ? ` · ruling ${res.ruling.id}` : '';
        setStatus({
          tone: 'ok',
          text: `${action.displayName} released — keys flipped ON: ${flipped}${ruling}.`,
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
                  <Callout tone={note().tone === 'danger' ? 'danger' : 'info'}>{note().text}</Callout>
                </div>
              )}
            </Show>

            <Show
              when={data().entries.some(
                (e) =>
                  e.state?.state === 'paused_by_owner' || e.state?.state === 'parked_by_governor',
              )}
            >
              <div class="wc-override-banner" role="region" aria-label="Active wallet stops">
                <div class="wc-override-banner__text">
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
                          e.state?.state === 'paused_by_owner' ? 'paused by you' : 'parked by governor'
                        })`,
                    )
                    .join(' · ')}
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
                                : `Pauses every other active wallet while keeping ${act.displayName} running. Wallets with an armed drain switch are skipped.`;
                          const confirmLabel =
                            act.kind === 'pause'
                              ? 'Confirm pause'
                              : act.kind === 'release'
                                ? 'Confirm release'
                                : 'Confirm pause others';
                          return (
                            <div class="wc-confirm-box" role="alertdialog" aria-label={confirmLabel}>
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
                                    act.kind === 'release'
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
                            % of the weekly pool allowed per ration day. Empty leaves the server value.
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
                          Key bindings <span class="sub">which registered key serves each room</span>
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
                                  <label class="wc-field__label" for={`binding-${entry.wallet.id}-${room}`}>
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
                                    Currently {boundLabel()}. Saving replaces this wallet's keys with
                                    exactly the ones selected here.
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
                          <Pill tone="neutral">{entry.settings.rollover_enabled ? 'rollover on' : 'rollover off'}</Pill>
                          {' '}
                          <Pill tone="neutral">
                            {entry.settings.cross_class_pause ? 'cross-class pause on' : 'cross-class pause off'}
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
