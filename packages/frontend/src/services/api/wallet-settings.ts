import { BASE_URL, fetchMutate, parseErrorMessage } from './core.js';

/**
 * Wallet settings API client (RET-720, owner order D-2026-11-22-13).
 *
 * This module talks to the REAL backend contract. There is no fixture and no
 * demo fallback here: every number on the settings page comes from the
 * server, and a server refusal is surfaced verbatim.
 *
 * Routes (all under `BASE_URL` = `/api/v1`):
 *
 *   GET  /wallets                 → { wallets: WalletListItem[] }
 *   GET  /wallets/:id/settings    → { settings: WalletSettingsView }
 *   PUT  /wallets/:id/settings    → { settings, changed, audit_id, ruling }
 *   GET  /wallets/:id/settings/audit → { audit: WalletAuditRow[] }
 *   GET  /wallet-console/keys     → { keys: ProviderKeyView[] }
 *
 * (`/wallet-console/keys`, not `/wallets/keys`: the wallets controller owns a
 * `:id` route that shadows any sibling path under `/wallets/`.)
 */

/** The owner-editable daily lines of a wallet (% of the weekly pool). */
export interface WalletDailyLines {
  base_pct?: number;
  rollover_pool_pct?: number;
  floor_pct?: number;
}

/** One wallet→key binding: which registered key serves this wallet per room. */
export interface WalletKeyBinding {
  room: string;
  tenant_provider_id: string;
  /** Display only — the server resolves these from the key id. */
  label?: string;
  /** Display only. */
  provider?: string;
}

/** The wallet settings as the server serves them. */
export interface WalletSettingsView {
  wallet_id: string;
  tenant_id: string;
  drain_day_enabled: boolean;
  priority: number;
  parked: boolean;
  kill_switch_fallback: boolean;
  daily_lines: WalletDailyLines | null;
  /** Owner reserve (% of the weekly pool); null = the governor's own reserve. */
  reserve_pct: number | null;
  rollover_enabled: boolean;
  cross_class_pause: boolean;
  key_bindings: WalletKeyBinding[];
  updated_at: string;
  updated_by_user_id: string | null;
}

/** A registered provider key a wallet can be bound to. */
export interface ProviderKeyView {
  id: string;
  label: string;
  provider: string;
  room: string;
  bound_wallet_id: string | null;
}

/** One audit row of a settings change (newest first). */
export interface WalletAuditRow {
  id: string;
  wallet_id: string;
  tenant_id: string;
  actor_user_id: string | null;
  action: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  ruling_id: string | null;
  created_at: string;
}

/** The decisions-ledger ruling minted for a settings change. */
export interface MintedRuling {
  id: string;
  minted_at: string;
  persisted: boolean;
}

/** The PUT response: the new settings, the audit row id and the minted ruling. */
export interface WalletSettingsUpdateResult {
  settings: WalletSettingsView;
  changed: boolean;
  audit_id: string | null;
  ruling: MintedRuling | null;
}

/** A wallet of the tenant (`GET /wallets`). */
export interface WalletListItem {
  id: string;
  name: string;
  color: string;
  member_keys: Array<{ tenant_provider_id: string; label: string; provider: string }>;
}

/** Runtime state reported by `GET /wallets/:id/state` (RET-776-B / RET-1012). */
export type WalletRuntimeState = 'running' | 'paused_by_owner' | 'parked_by_governor';

export interface WalletStateView {
  wallet_id: string;
  name: string;
  state: WalletRuntimeState;
  daily_left_pct: number | null;
  weekly_left_pct: number | null;
  read_at: string | null;
  numbers_stale: boolean;
  last_intent: { action: string; actor: string; at: string } | null;
  keys_active: boolean;
}

/** Response from `POST /wallets/:id/pause` and `POST /wallets/:id/release` (RET-1012-G3). */
export interface WalletManualActionResult {
  action: 'pause' | 'release';
  wallet_id: string;
  name: string;
  changed: boolean;
  accounts: string[];
  keys: Array<{ label: string; is_active: boolean }>;
  keys_flipped: string[];
  intent_written: boolean;
  audit_id: string | null;
  ruling: MintedRuling | null;
  state: WalletStateView;
}

export interface WalletOthersOutcome {
  wallet_id: string;
  name: string;
  state: WalletStateView;
  keys_flipped?: string[];
  intent_written?: boolean;
  why?: string;
  switches?: string[];
}

/** Response from `POST /wallet-console/pause-others` (RET-1012-G5). */
export interface WalletPauseOthersResult {
  action: 'pause-others';
  kept_wallet: { id: string; name: string };
  ruled_by: string;
  paused: WalletOthersOutcome[];
  skipped: WalletOthersOutcome[];
  state: WalletStateView;
}

/** Response from `POST /wallet-console/release-others` (RET-1012-G5). */
export interface WalletReleaseOthersResult {
  action: 'release-others';
  ruled_by: string;
  released: WalletOthersOutcome[];
  skipped: WalletOthersOutcome[];
}

/** Per-wallet cockpit override switch keys (RET-1069 / RET-1074 / RET-1448). */
export const WALLET_OVERRIDE_SWITCHES = [
  'release_reserve',
  'exempt_curfew',
  'exempt_daily_quota',
  'bypass_peak_hours',
  'ignore_5h_pace',
  'priority_fast_mode',
] as const;

export type WalletOverrideSwitchKey = (typeof WALLET_OVERRIDE_SWITCHES)[number];

export type WalletOverrideExpiryMode =
  'manual' | 'next_curfew' | 'until_timestamp' | 'until_daily_reset' | 'until_weekly_reset';

export interface WalletOverrideView {
  wallet_id: string;
  wallet_name: string;
  switch_key: WalletOverrideSwitchKey;
  enabled: boolean;
  raw_enabled: boolean;
  expired: boolean;
  expiry_mode: WalletOverrideExpiryMode;
  expires_at: string | null;
  reason: string;
  updated_at: string | null;
  updated_by_user_id: string | null;
  ruling_id: string | null;
  last_audit_id: string | null;
}

export interface WalletOverridesGroup {
  wallet_id: string;
  wallet_name: string;
  switches: Record<WalletOverrideSwitchKey, WalletOverrideView>;
}

export interface WalletOverridesListResult {
  wallets: WalletOverridesGroup[];
  active: WalletOverrideView[];
  active_count: number;
  published_at: string;
}

export interface SetWalletOverrideInput {
  enabled: boolean;
  expiry_mode?: WalletOverrideExpiryMode;
  expires_at?: string | null;
  reason?: string;
}

export interface SetWalletOverrideResult {
  override: WalletOverrideView;
  previous: {
    enabled: boolean;
    expiry_mode: WalletOverrideExpiryMode;
    expires_at: string | null;
    reason: string;
  };
  changed: boolean;
  audit_id: string | null;
  undo_token: string | null;
  ruling: MintedRuling | null;
}

export interface UndoWalletOverrideResult {
  reverted: boolean;
  already_reverted: boolean;
  reverted_audit_id: string;
  override: WalletOverrideView;
  audit_id: string | null;
  ruling: MintedRuling | null;
}

/** The patch body accepted by `PUT /wallets/:id/settings`. */
export interface UpdateWalletSettingsInput {
  drain_day_enabled?: boolean;
  priority?: number;
  parked?: boolean;
  kill_switch_fallback?: boolean;
  daily_lines?: WalletDailyLines | null;
  reserve_pct?: number | null;
  rollover_enabled?: boolean;
  cross_class_pause?: boolean;
  key_bindings?: Array<{ room: string; tenant_provider_id: string }>;
}

/**
 * GET with the server's own error message surfaced verbatim.
 *
 * `fetchJson` would hand back the raw body text; a Nest error body is JSON
 * (`{"message":"…"}`), so the owner would read a blob instead of the server's
 * sentence. `parseErrorMessage` unwraps it.
 */
async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, { credentials: 'include', cache: 'default' });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res));
  }
  return (await res.json()) as T;
}

/** The wallets of the tenant. Never a fixture: an empty list is an empty list. */
export async function fetchWallets(): Promise<WalletListItem[]> {
  const body = await getJson<{ wallets?: WalletListItem[] }>('/wallets');
  return body?.wallets ?? [];
}

/** The current settings of one wallet (defaults when never tuned). */
export async function fetchWalletSettings(walletId: string): Promise<WalletSettingsView> {
  const body = await getJson<{ settings: WalletSettingsView }>(
    `/wallets/${encodeURIComponent(walletId)}/settings`,
  );
  return body.settings;
}

/**
 * Apply a settings change.
 *
 * The server validates the patch, writes an audit row and auto-mints a
 * decisions-ledger ruling; the response carries both ids back.
 */
export async function updateWalletSettings(
  walletId: string,
  input: UpdateWalletSettingsInput,
): Promise<WalletSettingsUpdateResult> {
  return fetchMutate<WalletSettingsUpdateResult>(
    `/wallets/${encodeURIComponent(walletId)}/settings`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
}

/** The audit trail of one wallet (newest first). */
export async function fetchWalletAudit(
  walletId: string,
  limit?: number,
): Promise<WalletAuditRow[]> {
  const query = limit === undefined ? '' : `?limit=${encodeURIComponent(String(limit))}`;
  const body = await getJson<{ audit?: WalletAuditRow[] }>(
    `/wallets/${encodeURIComponent(walletId)}/settings/audit${query}`,
  );
  return body?.audit ?? [];
}

/**
 * The registered provider keys a wallet can be bound to.
 *
 * The path is `/wallet-console/keys` — NOT `/wallets/keys`: the wallets
 * controller owns a `:id` route that answers 404 for anything else under
 * `/wallets/`.
 */
export async function fetchProviderKeys(): Promise<ProviderKeyView[]> {
  const body = await getJson<{ keys?: ProviderKeyView[] }>('/wallet-console/keys');
  return body?.keys ?? [];
}

/** Live runtime state of one wallet (`GET /wallets/:id/state`). */
export async function fetchWalletState(walletId: string): Promise<WalletStateView> {
  const body = await getJson<{ state: WalletStateView }>(
    `/wallets/${encodeURIComponent(walletId)}/state`,
  );
  return body.state;
}

/**
 * Owner MANUAL PAUSE (`POST /wallets/:id/pause`, RET-1012-G3).
 * Flips governed keys OFF right away and records a never-auto-release hold.
 */
export async function pauseWallet(
  walletId: string,
  note?: string,
): Promise<WalletManualActionResult> {
  return fetchMutate<WalletManualActionResult>(`/wallets/${encodeURIComponent(walletId)}/pause`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(note ? { note } : {}),
  });
}

/**
 * Owner MANUAL RELEASE (`POST /wallets/:id/release`, RET-1012-G3).
 * Turns governed keys back ON; governor budget and 5h caps still govern from next tick.
 */
export async function releaseWallet(
  walletId: string,
  note?: string,
): Promise<WalletManualActionResult> {
  return fetchMutate<WalletManualActionResult>(`/wallets/${encodeURIComponent(walletId)}/release`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(note ? { note } : {}),
  });
}

/**
 * Pause every other governed wallet except `keptWalletId`
 * (`POST /wallet-console/pause-others`, RET-1012-G5).
 */
export async function pauseOtherWallets(
  keptWalletId: string,
  note?: string,
): Promise<WalletPauseOthersResult> {
  return fetchMutate<WalletPauseOthersResult>('/wallet-console/pause-others', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ wallet: keptWalletId, ...(note ? { note } : {}) }),
  });
}

/**
 * Release only wallets currently held by a `pause-all-except` stop
 * (`POST /wallet-console/release-others`, RET-1012-G5).
 */
export async function releaseOtherWallets(note?: string): Promise<WalletReleaseOthersResult> {
  return fetchMutate<WalletReleaseOthersResult>('/wallet-console/release-others', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(note ? { note } : {}),
  });
}

/**
 * List all per-wallet cockpit override switches plus the flat `active` list
 * (`GET /wallet-console/overrides`, RET-1069).
 */
export async function fetchWalletOverrides(): Promise<WalletOverridesListResult> {
  return getJson<WalletOverridesListResult>('/wallet-console/overrides');
}

/**
 * Toggle one per-wallet cockpit override switch
 * (`PUT /wallets/:id/overrides/:switchKey`, RET-1069).
 */
export async function setWalletOverride(
  walletId: string,
  switchKey: WalletOverrideSwitchKey,
  input: SetWalletOverrideInput,
): Promise<SetWalletOverrideResult> {
  return fetchMutate<SetWalletOverrideResult>(
    `/wallets/${encodeURIComponent(walletId)}/overrides/${encodeURIComponent(switchKey)}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
}

/**
 * Idempotent 1-click Undo for a prior override change
 * (`POST /wallet-console/overrides/undo/:auditId`, RET-1069).
 */
export async function undoWalletOverride(auditId: string): Promise<UndoWalletOverrideResult> {
  return fetchMutate<UndoWalletOverrideResult>(
    `/wallet-console/overrides/undo/${encodeURIComponent(auditId)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    },
  );
}

/** Human-readable label for a cockpit override switch key (RET-1074). */
export function overrideSwitchLabel(switchKey: WalletOverrideSwitchKey): string {
  if (switchKey === 'release_reserve') return "Release today's reserve";
  if (switchKey === 'exempt_curfew') return 'Exempt from curfew';
  if (switchKey === 'exempt_daily_quota') return 'Exempt from daily quota';
  if (switchKey === 'bypass_peak_hours') return 'Bypass peak hours (20:00–10:00 AST)';
  if (switchKey === 'priority_fast_mode') return '⚡ Priority Fast Mode';
  return 'Ignore 5-hour pace';
}

/** Human-readable expiry summary for active override chips and banners (RET-1074). */
export function formatOverrideExpiry(
  expiryMode: WalletOverrideExpiryMode,
  expiresAt: string | null,
): string {
  if (expiryMode === 'manual' || !expiresAt) return 'until turned off';
  const d = new Date(expiresAt);
  if (Number.isNaN(d.getTime())) return `until ${expiresAt}`;
  const formatted = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Santo_Domingo',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(d);
  if (expiryMode === 'next_curfew') return `until curfew (${formatted} AST)`;
  if (expiryMode === 'until_daily_reset') return `until daily reset (${formatted} AST)`;
  if (expiryMode === 'until_weekly_reset') return `until weekly reset (${formatted} AST)`;
  return `until ${formatted} AST`;
}

/**
 * The rooms the owner can bind a key in: every room the tenant has a
 * registered key for, plus every room the wallet already has a binding in.
 */
export function bindingRooms(keys: ProviderKeyView[], bindings: WalletKeyBinding[]): string[] {
  const rooms = new Set<string>();
  for (const key of keys) if (key.room) rooms.add(key.room);
  for (const binding of bindings) if (binding.room) rooms.add(binding.room);
  return [...rooms].sort((a, b) => a.localeCompare(b));
}

/** The keys of one room, as options for the binding editor. */
export function keysForRoom(keys: ProviderKeyView[], room: string): ProviderKeyView[] {
  return keys.filter((key) => key.room === room);
}

/**
 * Build the `key_bindings` body from the owner's per-room choice.
 *
 * Only rooms with a chosen key are sent: the server replaces the wallet's
 * membership with exactly the keys it receives, so an empty room means "no key
 * in this room" — the server drops the old member.
 */
export function buildKeyBindings(
  keys: ProviderKeyView[],
  selection: Record<string, string>,
): Array<{ room: string; tenant_provider_id: string }> {
  const out: Array<{ room: string; tenant_provider_id: string }> = [];
  for (const room of Object.keys(selection).sort((a, b) => a.localeCompare(b))) {
    const id = selection[room];
    if (!id) continue;
    const key = keys.find((k) => k.id === id);
    if (!key) continue;
    out.push({ room, tenant_provider_id: id });
  }
  return out;
}
