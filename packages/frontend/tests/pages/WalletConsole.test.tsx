import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@solidjs/testing-library';

vi.mock('@solidjs/meta', () => ({
  Title: (props: any) => <title>{props.children}</title>,
  Meta: () => null,
}));

const mockGetWalletConsoleAccess = vi.fn();
const mockGetLoadBalancer = vi.fn();
const mockGetAdmissionMonitor = vi.fn();
const mockGetDailyProgress = vi.fn();
const mockGetPublicQuota = vi.fn();
const mockAskCrew = vi.fn();

vi.mock('../../src/services/api/public-quota', async () => {
  const actual = await vi.importActual<typeof import('../../src/services/api/public-quota')>(
    '../../src/services/api/public-quota',
  );
  return {
    ...actual,
    getPublicQuota: () => mockGetPublicQuota(),
  };
});

vi.mock('../../src/services/api/wallet-console', async () => {
  const actual = await vi.importActual<typeof import('../../src/services/api/wallet-console')>(
    '../../src/services/api/wallet-console',
  );
  return {
    ...actual,
    getWalletConsoleAccess: () => mockGetWalletConsoleAccess(),
    getLoadBalancer: () => mockGetLoadBalancer(),
    getAdmissionMonitor: () => mockGetAdmissionMonitor(),
    getDailyProgress: () => mockGetDailyProgress(),
    askCrew: (...args: unknown[]) => mockAskCrew(...args),
  };
});

const mockFetchWallets = vi.fn();
const mockFetchWalletSettings = vi.fn();
const mockFetchWalletState = vi.fn();
const mockFetchWalletAudit = vi.fn();
const mockFetchProviderKeys = vi.fn();
const mockUpdateWalletSettings = vi.fn();
const mockPauseWallet = vi.fn();
const mockReleaseWallet = vi.fn();
const mockPauseOtherWallets = vi.fn();
const mockReleaseOtherWallets = vi.fn();
const mockFetchWalletOverrides = vi.fn();
const mockSetWalletOverride = vi.fn();
const mockUndoWalletOverride = vi.fn();

vi.mock('../../src/services/api/wallet-settings', async () => {
  const actual = await vi.importActual<typeof import('../../src/services/api/wallet-settings')>(
    '../../src/services/api/wallet-settings',
  );
  return {
    ...actual,
    fetchWallets: (...args: unknown[]) => mockFetchWallets(...args),
    fetchWalletSettings: (...args: unknown[]) => mockFetchWalletSettings(...args),
    fetchWalletState: (...args: unknown[]) => mockFetchWalletState(...args),
    fetchWalletAudit: (...args: unknown[]) => mockFetchWalletAudit(...args),
    fetchProviderKeys: (...args: unknown[]) => mockFetchProviderKeys(...args),
    updateWalletSettings: (...args: unknown[]) => mockUpdateWalletSettings(...args),
    pauseWallet: (...args: unknown[]) => mockPauseWallet(...args),
    releaseWallet: (...args: unknown[]) => mockReleaseWallet(...args),
    pauseOtherWallets: (...args: unknown[]) => mockPauseOtherWallets(...args),
    releaseOtherWallets: (...args: unknown[]) => mockReleaseOtherWallets(...args),
    fetchWalletOverrides: (...args: unknown[]) => mockFetchWalletOverrides(...args),
    setWalletOverride: (...args: unknown[]) => mockSetWalletOverride(...args),
    undoWalletOverride: (...args: unknown[]) => mockUndoWalletOverride(...args),
  };
});

import WalletSettings from '../../src/pages/WalletSettings';
import LoadBalancer from '../../src/pages/LoadBalancer';
import DailyProgress from '../../src/pages/DailyProgress';

/* ------------------------------------------------------------------ */
/* Local fixtures — the LIVE server shapes. Never a demo payload in src. */
/* ------------------------------------------------------------------ */

const walletList = [
  {
    id: 'w-main',
    name: 'MAIN',
    color: 'main',
    member_keys: [{ tenant_provider_id: 'tp-1', label: 'RCR', provider: 'zai' }],
  },
];

const walletSettings = {
  wallet_id: 'w-main',
  tenant_id: 't-1',
  drain_day_enabled: true,
  priority: 1,
  parked: false,
  kill_switch_fallback: false,
  daily_lines: { base_pct: 10, rollover_pool_pct: 0.74409, floor_pct: 4 },
  reserve_pct: 4.28571,
  rollover_enabled: true,
  cross_class_pause: false,
  key_bindings: [{ room: 'RCR', tenant_provider_id: 'tp-1', label: 'RCR', provider: 'zai' }],
  updated_at: '2026-11-21T18:40:00.000Z',
  updated_by_user_id: 'u-1',
};

const providerKeys = [
  { id: 'tp-1', label: 'RCR', provider: 'zai', room: 'RCR', bound_wallet_id: 'w-main' },
  { id: 'tp-2', label: 'CCR set', provider: 'zai', room: 'CCR', bound_wallet_id: null },
];

const balancerResponse = {
  admission: { label: 'Live', tone: 'ok' as const },
  cards: [
    {
      wallet_id: 'w-main',
      name: 'MAIN',
      display_name: 'MAIN (Z.AI Max)',
      provider: 'zai',
      state: { label: 'Drawing', tone: 'ok' as const },
      lane_tags: ['RCR'],
      lane_tags_live: true,
      in_flight: 8,
      ceiling: 10,
      window: { pct_left: 57.5, resets_label: '11-22 07:13' },
      weekly: { pct_left: 28.8, resets_label: '11-28 07:13' },
      priority: 1,
      priority_hint: 'Priority 1',
      provider_state: { label: 'Live', tone: 'ok' as const, detail: '2026-11-21T18:53:20.000Z' },
    },
  ],
  provider_state: [{ provider: 'zai', value: 'RCR: live' }],
  lane_targets: { target_band: '6–10 lanes' },
  engine: {
    rollover_enabled: true,
    rollover_model: 'carry-surplus',
    rollover_mode: 'strict',
    rollover_active: 'RCR',
    rollover_reason: 'completed-day surplus replayed',
    primary: 'RCR',
    primary_usable_pct: 28.8,
    backup: 'CCR set',
    backup_usable_pct: 12.4,
    backup_membership_active: true,
    backup_membership_end: '2026-12-01T00:00:00.000Z',
    new_ration_day: false,
    week_start: '2026-11-18T00:00:00.000Z',
    day_start_utc: '00:00',
    day_epoch: '2026-11-21T00:00:00.000Z',
    enforce_tick_at: '2026-11-21T18:40:00.000Z',
  },
  day_lines: [
    {
      wallet_id: 'w-main',
      name: 'MAIN',
      display_name: 'MAIN (Z.AI Max)',
      provider: 'zai',
      account: 'MAIN',
      day_label: 'day 1',
      allowed_pct: 10.74409,
      used_pct: 4.092248,
      remaining_pct: 6.651842,
      base_pct: 10,
      rollover_pct: 0.74409,
      reserve_pct: 4.28571,
      accrued_at_lift_pct: 8.57142,
      available_pct: 10.74409,
      floor_pct: 4,
      pace_pct_per_h: 1.364,
      projected_end_pct: 24.644,
      working_hours_left: 15,
      day_elapsed_hours: 3,
      day_epoch: 1763700000,
      day_start_utc: '00:00',
      anchor_note: 'provider reset stamp',
      anchor_source: 'provider',
      anchor_stale: false,
      five_h: { pct_left: 57.5, reset_at: '2026-11-22T07:13:00.000Z', resets_label: '11-22 07:13' },
      weekly: { pct_left: 28.8, reset_at: '2026-11-28T07:13:00.000Z', resets_label: '11-28 07:13' },
    },
  ],
  enforce_tick_at: '2026-11-21T18:40:00.000Z',
};

const progressResponse = {
  blocks: [
    {
      wallet_id: 'w-main',
      name: 'MAIN',
      display_name: 'MAIN (Z.AI Max)',
      color: 'main',
      provider: 'zai',
      used_pct: 4.092248,
      allowed_pct: 10.74409,
      projected_pct: 4.092248,
      still_allowed_pct: 6.651842,
      floor_pct: 4,
      pace: 'ahead' as const,
      badges: [],
      formula: {
        label: 'allowed today',
        terms: [
          { op: '', label: 'base', value: 10, unit: '%' },
          { op: '+', label: 'rollover pool', value: 0.74409, unit: '%' },
          { op: '−', label: 'locked floor', value: 4, unit: '%' },
        ],
        result: { label: 'allowed today =', value: 10.74409, unit: '%' },
        ruling_id: null,
      },
      resets_label: 'day 1',
      reset_hint: 'RET-670-V3 day window',
      note: null,
      account: 'MAIN',
      day_label: 'day 1',
      published: true,
      published_note: null,
      five_h: { pct_left: 57.5, reset_at: '2026-11-22T07:13:00.000Z', resets_label: '11-22 07:13' },
      weekly: { pct_left: 28.8, reset_at: '2026-11-28T07:13:00.000Z', resets_label: '11-28 07:13' },
      spent_week_pct: 41.2,
      weekly_pool: 1200,
      denomination: 'credits',
      pace_pct_per_h: 1.364,
      projected_end_pct: 24.644,
      working_hours_left: 15,
      reserve_pct: 4.28571,
      accrued_at_lift_pct: 8.57142,
      rollover_pct: 0.74409,
      day_start_utc: '00:00',
      anchor_note: 'provider reset stamp',
      anchor_stale: false,
    },
  ],
  burn: {
    in_flight: 8,
    recommended: 8,
    quota_headroom_pct: 28.8,
    target_band: '6–10',
    verdict: 'Advisory only — the console proposes, the governor moves.',
    advisory: true,
  },
  heatmap: { weeks: [], note: 'Per-day burn history is not published by the read API yet.' },
  day_strip: null,
  audit: [],
  available: true,
  unavailable_reason: null,
};

const publicQuotaFixture = {
  wallets: {} as any,
  wallets_v2: [
    {
      name: 'OPENAI',
      display_name: 'CODEX (OpenAI Pro 100)',
      plan_name: 'ChatGPT Pro 100 / Codex',
      source: 'openai-wham-usage',
      color: 'teal',
      published: true,
      used_today_pct: 10,
      allowed_today_pct: 14.29,
      base_pct: 10,
      reserve_today_pct: 4.29,
      rollover_pct: 0,
      day_resets_at: '2026-12-14T21:43:25.000Z',
      five_h_used_pct: null,
      five_h_resets_at: null,
      five_h_rule: 'openai-wham-usage',
      weekly_used_pct: 10,
      weekly_pct_left: 90,
      weekly_resets_at: '2026-12-20T21:43:25.000Z',
      pace: null,
      parked: false,
      stale: false,
      polled_at: '2026-12-14T16:43:15.569Z',
      limit_exposed: true,
      counter: null,
      note: null,
      left_overall_pct: 90,
      today_allocation: 14.29,
      today_used: 10,
      today_left: 4.29,
      left_today_pct: 30.02,
      allocation_unit: 'percent' as const,
      reserve_locked: 0,
      reserve_unlockable: 4.29,
      state: 'running',
      state_code: 'running' as const,
      unlocks_at: '2026-12-14T21:43:25.000Z',
      last_reading_at: '2026-12-14T16:43:15.569Z',
      error: null,
    },
    {
      name: 'MAIN',
      display_name: 'MAIN (Z.AI Max)',
      plan_name: 'GLM Coding Max',
      source: 'zai-coding-plan',
      color: 'red',
      published: true,
      used_today_pct: 4.5,
      allowed_today_pct: 5.4,
      base_pct: 10,
      reserve_today_pct: 0,
      rollover_pct: 0,
      day_resets_at: '2026-12-15T08:45:40Z',
      five_h_used_pct: 0,
      five_h_resets_at: null,
      five_h_rule: 'min',
      weekly_used_pct: 81,
      weekly_pct_left: 19,
      weekly_resets_at: '2026-12-16T08:45:40Z',
      pace: null,
      parked: false,
      stale: false,
      polled_at: '2026-12-14T16:43:15.569Z',
      limit_exposed: true,
      counter: null,
      note: null,
      left_overall_pct: 19,
      today_allocation: 5.4,
      today_used: 4.5,
      today_left: 0.9,
      left_today_pct: 16.67,
      allocation_unit: 'percent' as const,
      reserve_locked: null,
      reserve_unlockable: 0,
      state: 'running',
      state_code: 'running' as const,
      unlocks_at: '2026-12-15T08:45:40Z',
      last_reading_at: '2026-12-14T16:43:15.569Z',
      error: null,
    },
    {
      name: 'ALIBABA',
      display_name: 'ALIBABA (Qwen Personal Pro)',
      plan_name: 'Alibaba Model Studio (Qwen)',
      source: 'alibaba-credits-file',
      color: 'violet',
      published: true,
      used_today_pct: 6.12,
      allowed_today_pct: 8.15,
      base_pct: 2.5,
      reserve_today_pct: 0,
      rollover_pct: 5.65,
      day_resets_at: '2026-12-15T14:00:00Z',
      five_h_used_pct: null,
      five_h_resets_at: null,
      five_h_rule: 'none',
      weekly_used_pct: 30.47,
      weekly_pct_left: 69.53,
      weekly_resets_at: '2027-01-04T16:00:00.000Z',
      pace: null,
      parked: false,
      stale: false,
      polled_at: '2026-12-14T16:44:15.000Z',
      limit_exposed: true,
      counter: null,
      note: null,
      left_overall_pct: 69.53,
      today_allocation: 8.15,
      today_used: 6.12,
      today_left: 2.03,
      left_today_pct: 24.91,
      allocation_unit: 'percent' as const,
      reserve_locked: 0.83,
      reserve_unlockable: 0,
      state: 'running',
      state_code: 'running' as const,
      unlocks_at: '2026-12-15T14:00:00Z',
      last_reading_at: '2026-12-14T16:44:15.000Z',
      error: null,
    },
    {
      name: 'GEMINI',
      display_name: 'GEMINI / Antigravity',
      plan_name: 'Google AI / Antigravity',
      source: 'google-ai-pro',
      color: 'indigo',
      published: true,
      used_today_pct: 5.66,
      allowed_today_pct: 10,
      base_pct: 10,
      reserve_today_pct: 0,
      rollover_pct: 0,
      day_resets_at: '2026-12-15T04:00:00.000Z',
      five_h_used_pct: 41,
      five_h_resets_at: null,
      five_h_rule: 'estimated',
      weekly_used_pct: 65.8,
      weekly_pct_left: 34.2,
      weekly_resets_at: '2026-12-21T04:00:00.000Z',
      pace: null,
      parked: false,
      stale: false,
      polled_at: '2026-12-14T16:35:25Z',
      limit_exposed: true,
      counter: { today: 396, five_h: 246, week: 4606 },
      note: 'Est. from local Antigravity turns',
      left_overall_pct: 34.2,
      today_allocation: 10,
      today_used: 5.66,
      today_left: 4.34,
      left_today_pct: 43.4,
      allocation_unit: 'percent' as const,
      reserve_locked: 4.29,
      reserve_unlockable: 0,
      state: 'running',
      state_code: 'running' as const,
      unlocks_at: '2026-12-15T04:00:00.000Z',
      last_reading_at: '2026-12-14T16:35:25Z',
      error: null,
    },
  ],
  tick_at: '2026-12-14T16:40:34Z',
  generated_at: '2026-12-14T16:44:18Z',
  stale: false,
  polled_at: '2026-12-14T16:44:15Z',
  ration_available: true,
  ration_unavailable_reason: null,
};

const admissionMonitorFixture = {
  available: true,
  fetched_at: '2026-12-14T18:13:00Z',
  error: null,
  service: 'mnfs-admission',
  version: 'ret395-2.13',
  uptime_s: 4265,
  global: {
    in_flight: 2,
    target: 22,
    ceiling: 26,
    voice_reserved_slots: 4,
    queue_waiting: { voice: 0, owner: 0, default: 0, total: 0 },
    queue_max: 64,
    queue_wait_max_ms: 90000,
    held_429_now: 0,
    halted: false,
    stop_active: false,
    last_error_code: '1302',
  },
  policy: {
    enabled: true,
    mtime_iso: '2026-12-14T17:17:17Z',
    reloads: 3,
    error: null,
  },
  providers: [
    {
      key: 'openai',
      label: 'OpenAI (Codex)',
      active_wallet: true,
      in_flight: 1,
      target: 5,
      limit: 22,
      paced: false,
      slot_gap_ms: 0,
    },
    {
      key: 'alibaba',
      label: 'Alibaba (Qwen)',
      active_wallet: true,
      in_flight: 0,
      target: 20,
      limit: 22,
      paced: false,
      slot_gap_ms: 0,
    },
    {
      key: 'zai-max',
      label: 'Z.AI Max (retired)',
      active_wallet: false,
      in_flight: 0,
      target: 5,
      limit: 5,
      paced: true,
      slot_gap_ms: 500,
    },
  ],
  openai_gates: {
    conc_enabled: true,
    max_astra: 1,
    max_luna: 4,
    conc_wait_s: 30,
    budget_enabled: true,
    pct_throttle: 10.5,
    throttle_ms: 3000,
    pct_no_bg: 11.5,
    pct_owner_only: 12.5,
    pct_hard_stop: 14.2,
    throttled: 299,
    rejected_no_bg: 0,
    rejected_owner_only: 929,
    rejected_hard_stop: 70,
    conc_rejected: 0,
  },
  active_halts: [],
  totals: {
    admitted: 460539,
    queued: 189833,
    owner_admitted: 3119,
    voice_admitted: 0,
    voice_queued: 0,
    voice_last_wait_ms: 0,
    voice_max_wait_ms: 0,
    rejected_queue_full: 4627,
    rejected_queue_wait: 1641,
    held_429: 2091,
    held_429_released: 2370,
    held_429_expired: 1214,
    account_ration_rejected: 17454,
    ration_prehalt_denied: 8831,
    curfew_rejected: 281,
    psm_rejected: 1069,
    ov_dedupe_hits: 1,
    ghost_blocked: 23,
  },
};

beforeEach(() => {
  mockGetWalletConsoleAccess.mockReset();
  mockGetLoadBalancer.mockReset();
  mockGetAdmissionMonitor.mockReset();
  mockGetDailyProgress.mockReset();
  mockGetPublicQuota.mockReset();
  mockAskCrew.mockReset();
  mockFetchWallets.mockReset();
  mockFetchWalletSettings.mockReset();
  mockFetchWalletState.mockReset();
  mockFetchWalletAudit.mockReset();
  mockFetchProviderKeys.mockReset();
  mockUpdateWalletSettings.mockReset();
  mockPauseWallet.mockReset();
  mockReleaseWallet.mockReset();
  mockPauseOtherWallets.mockReset();
  mockReleaseOtherWallets.mockReset();
  mockFetchWalletOverrides.mockReset();
  mockSetWalletOverride.mockReset();
  mockUndoWalletOverride.mockReset();

  mockGetWalletConsoleAccess.mockResolvedValue({ owner: true, available: true });
  mockGetLoadBalancer.mockResolvedValue(balancerResponse);
  mockGetAdmissionMonitor.mockResolvedValue(admissionMonitorFixture);
  mockGetDailyProgress.mockResolvedValue(progressResponse);
  mockGetPublicQuota.mockResolvedValue(publicQuotaFixture);
  mockAskCrew.mockResolvedValue({ ok: true, card_ref: 'needs-you #1' });

  mockFetchWalletOverrides.mockResolvedValue({
    wallets: [
      {
        wallet_id: 'w-main',
        wallet_name: 'MAIN',
        switches: {
          exempt_curfew: {
            wallet_id: 'w-main',
            wallet_name: 'MAIN',
            switch_key: 'exempt_curfew',
            enabled: false,
            raw_enabled: false,
            expired: false,
            expiry_mode: 'manual',
            expires_at: null,
            reason: '',
            updated_at: null,
            updated_by_user_id: null,
            ruling_id: null,
            last_audit_id: null,
          },
          exempt_daily_quota: {
            wallet_id: 'w-main',
            wallet_name: 'MAIN',
            switch_key: 'exempt_daily_quota',
            enabled: false,
            raw_enabled: false,
            expired: false,
            expiry_mode: 'manual',
            expires_at: null,
            reason: '',
            updated_at: null,
            updated_by_user_id: null,
            ruling_id: null,
            last_audit_id: null,
          },
          ignore_5h_pace: {
            wallet_id: 'w-main',
            wallet_name: 'MAIN',
            switch_key: 'ignore_5h_pace',
            enabled: false,
            raw_enabled: false,
            expired: false,
            expiry_mode: 'manual',
            expires_at: null,
            reason: '',
            updated_at: null,
            updated_by_user_id: null,
            ruling_id: null,
            last_audit_id: null,
          },
        },
      },
    ],
    active: [],
    active_count: 0,
    published_at: '2026-12-11T03:00:00.000Z',
  });

  mockFetchWallets.mockResolvedValue(walletList);
  mockFetchWalletSettings.mockResolvedValue(walletSettings);
  mockFetchWalletState.mockResolvedValue({
    wallet_id: 'w-main',
    name: 'MAIN',
    state: 'running',
    daily_left_pct: 10.2,
    weekly_left_pct: 68.5,
    read_at: '2026-12-11T02:00:00.000Z',
    numbers_stale: false,
    last_intent: null,
    keys_active: true,
  });
  mockFetchWalletAudit.mockResolvedValue([
    {
      id: 'audit-1',
      wallet_id: 'w-main',
      tenant_id: 't-1',
      actor_user_id: 'u-1',
      action: 'settings.update',
      before: { base_pct: 10 },
      after: { base_pct: 11 },
      ruling_id: 'D-2026-11-22-01',
      created_at: '2026-11-21T18:40:00.000Z',
    },
  ]);
  mockFetchProviderKeys.mockResolvedValue(providerKeys);
  mockUpdateWalletSettings.mockResolvedValue({
    settings: { ...walletSettings, daily_lines: { ...walletSettings.daily_lines, base_pct: 11 } },
    changed: true,
    audit_id: 'audit-1',
    ruling: { id: 'D-2026-11-22-01', minted_at: '2026-11-21T18:40:00.000Z', persisted: true },
  });
});

describe('WalletSettings', () => {
  it('renders the wallet with its plan name and the live editable rules', async () => {
    const { container } = render(() => <WalletSettings />);
    await waitFor(() => expect(container.textContent).toContain('MAIN (Z.AI Max)'));
    expect(container.querySelector('#base-w-main')).not.toBeNull();
    expect(container.querySelector('#reserve-w-main')).not.toBeNull();
    expect((container.querySelector('#base-w-main') as HTMLInputElement).value).toBe('10');
    expect((container.querySelector('#reserve-w-main') as HTMLInputElement).value).toBe('4.28571');
  });

  it('offers the rollover and cross-class pause rules as toggles', async () => {
    const { container } = render(() => <WalletSettings />);
    await waitFor(() => expect(container.querySelector('#rollover-w-main')).not.toBeNull());
    expect((container.querySelector('#rollover-w-main') as HTMLInputElement).checked).toBe(true);
    expect((container.querySelector('#pause-w-main') as HTMLInputElement).checked).toBe(false);
  });

  it('binds a registered key per room', async () => {
    const { container } = render(() => <WalletSettings />);
    await waitFor(() => expect(container.querySelector('#binding-w-main-RCR')).not.toBeNull());
    const select = container.querySelector('#binding-w-main-RCR') as HTMLSelectElement;
    expect(select.value).toBe('tp-1');
  });

  it('pauses a running wallet via confirm dialog and shows flipped keys + ruling', async () => {
    mockPauseWallet.mockResolvedValue({
      action: 'pause',
      wallet_id: 'w-main',
      name: 'MAIN',
      changed: true,
      accounts: ['zai-max'],
      keys: [{ label: 'RCR', is_active: false }],
      keys_flipped: ['RCR'],
      intent_written: true,
      audit_id: 'audit-p1',
      ruling: { id: 'D-2026-12-04-33', minted_at: '2026-12-11T02:30:00Z', persisted: true },
      state: {
        wallet_id: 'w-main',
        name: 'MAIN',
        state: 'paused_by_owner',
        daily_left_pct: 10.2,
        weekly_left_pct: 68.5,
        read_at: '2026-12-11T02:30:00Z',
        numbers_stale: false,
        last_intent: { action: 'pause', actor: 'owner', at: '2026-12-11T02:30:00Z' },
        keys_active: false,
      },
    });
    const { container } = render(() => <WalletSettings />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Pause wallet' })).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: 'Pause wallet' }));
    const noteInput = screen.getByLabelText('Manual action note') as HTMLInputElement;
    fireEvent.input(noteInput, { target: { value: 'testing fallback' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm pause' }));
    await waitFor(() => expect(mockPauseWallet).toHaveBeenCalledWith('w-main', 'testing fallback'));
    await waitFor(() =>
      expect(container.textContent).toContain('keys flipped OFF: RCR · ruling D-2026-12-04-33'),
    );
  });

  it('shows Release wallet + active stops banner when wallet is paused by owner', async () => {
    mockFetchWalletState.mockResolvedValue({
      wallet_id: 'w-main',
      name: 'MAIN',
      state: 'paused_by_owner',
      daily_left_pct: 10.2,
      weekly_left_pct: 68.5,
      read_at: '2026-12-11T02:30:00Z',
      numbers_stale: false,
      last_intent: { action: 'pause', actor: 'owner', at: '2026-12-11T02:30:00Z' },
      keys_active: false,
    });
    mockReleaseWallet.mockResolvedValue({
      action: 'release',
      wallet_id: 'w-main',
      name: 'MAIN',
      changed: true,
      accounts: ['zai-max'],
      keys: [{ label: 'RCR', is_active: true }],
      keys_flipped: ['RCR'],
      intent_written: true,
      audit_id: 'audit-r1',
      ruling: { id: 'D-2026-12-04-33', minted_at: '2026-12-11T02:31:00Z', persisted: true },
      state: {
        wallet_id: 'w-main',
        name: 'MAIN',
        state: 'running',
        daily_left_pct: 10.2,
        weekly_left_pct: 68.5,
        read_at: '2026-12-11T02:31:00Z',
        numbers_stale: false,
        last_intent: { action: 'resume', actor: 'owner', at: '2026-12-11T02:31:00Z' },
        keys_active: true,
      },
    });
    const { container } = render(() => <WalletSettings />);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Release wallet' })).toBeDefined(),
    );
    expect(container.textContent).toContain('Active wallet stops:');
    expect(container.textContent).toContain('Paused by you (manual hold)');
    fireEvent.click(screen.getByRole('button', { name: 'Release wallet' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm release' }));
    await waitFor(() => expect(mockReleaseWallet).toHaveBeenCalledWith('w-main', undefined));
    await waitFor(() => expect(container.textContent).toContain('keys flipped ON: RCR'));
  });

  it('runs pause-others and surfaces skipped wallets verbatim', async () => {
    mockPauseOtherWallets.mockResolvedValue({
      action: 'pause-others',
      kept_wallet: { id: 'w-main', name: 'MAIN' },
      ruled_by: 'D-2026-12-04-36',
      paused: [{ wallet_id: 'w-mm', name: 'MM', state: {} }],
      skipped: [{ wallet_id: 'w-ali', name: 'ALIBABA', state: {}, why: 'drain switch armed' }],
      state: {},
    });
    const { container } = render(() => <WalletSettings />);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Pause other wallets' })).toBeDefined(),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Pause other wallets' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm pause others' }));
    await waitFor(() => expect(mockPauseOtherWallets).toHaveBeenCalledWith('w-main', undefined));
    await waitFor(() =>
      expect(container.textContent).toContain(
        'Kept MAIN running — paused others: MM · skipped: ALIBABA (drain switch armed)',
      ),
    );
  });

  it('surfaces server refusal (e.g. 409 drain active) verbatim on manual pause failure', async () => {
    mockPauseWallet.mockRejectedValue(new Error('Drain switch is armed on zai-max'));
    const { container } = render(() => <WalletSettings />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Pause wallet' })).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: 'Pause wallet' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm pause' }));
    await waitFor(() =>
      expect(container.textContent).toContain('Drain switch is armed on zai-max'),
    );
  });

  it('writes the rules to the settings store and shows the server audit + ruling', async () => {
    const { container } = render(() => <WalletSettings />);
    await waitFor(() => expect(container.querySelector('#base-w-main')).not.toBeNull());
    fireEvent.input(container.querySelector('#base-w-main') as HTMLInputElement, {
      target: { value: '11' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save & mint ruling' }));
    await waitFor(() =>
      expect(mockUpdateWalletSettings).toHaveBeenCalledWith(
        'w-main',
        expect.objectContaining({
          daily_lines: expect.objectContaining({ base_pct: 11 }),
          reserve_pct: 4.28571,
          rollover_enabled: true,
          cross_class_pause: false,
          key_bindings: [{ room: 'RCR', tenant_provider_id: 'tp-1' }],
        }),
      ),
    );
    await waitFor(() => expect(container.textContent).toContain('audit audit-1'));
    await waitFor(() => expect(container.textContent).toContain('ruling D-2026-11-22-01'));
  });

  it('renders the server-written audit trail', async () => {
    const { container } = render(() => <WalletSettings />);
    await waitFor(() => expect(container.textContent).toContain('settings.update'));
    expect(container.textContent).toContain('D-2026-11-22-01');
  });

  it('surfaces the server error verbatim when the save fails', async () => {
    mockUpdateWalletSettings.mockRejectedValue(new Error('reserve_pct must be between 0 and 100'));
    const { container } = render(() => <WalletSettings />);
    await waitFor(() => expect(container.querySelector('#base-w-main')).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Save & mint ruling' }));
    await waitFor(() =>
      expect(container.textContent).toContain('reserve_pct must be between 0 and 100'),
    );
  });

  it('toggles a cockpit override switch with expiry, confirm step, and 1-click Undo (RET-1074)', async () => {
    mockSetWalletOverride.mockResolvedValue({
      override: {
        wallet_id: 'w-main',
        wallet_name: 'MAIN',
        switch_key: 'exempt_curfew',
        enabled: true,
        raw_enabled: true,
        expired: false,
        expiry_mode: 'next_curfew',
        expires_at: '2026-12-11T04:30:00.000Z',
        reason: 'Overnight drain',
        updated_at: '2026-12-11T03:00:00.000Z',
        updated_by_user_id: 'u-1',
        ruling_id: 'D-2026-12-11-01',
        last_audit_id: 'audit-ovr-1',
      },
      previous: { enabled: false, expiry_mode: 'manual', expires_at: null, reason: '' },
      changed: true,
      audit_id: 'audit-ovr-1',
      undo_token: 'audit-ovr-1',
      ruling: { id: 'D-2026-12-11-01', minted_at: '2026-12-11T03:00:00.000Z', persisted: true },
    });
    mockUndoWalletOverride.mockResolvedValue({
      reverted: true,
      already_reverted: false,
      reverted_audit_id: 'audit-ovr-1',
      override: {
        wallet_id: 'w-main',
        wallet_name: 'MAIN',
        switch_key: 'exempt_curfew',
        enabled: false,
        raw_enabled: false,
        expired: false,
        expiry_mode: 'manual',
        expires_at: null,
        reason: '',
        updated_at: '2026-12-11T03:01:00.000Z',
        updated_by_user_id: 'u-1',
        ruling_id: 'D-2026-12-11-02',
        last_audit_id: null,
      },
      audit_id: 'audit-undo-1',
      ruling: { id: 'D-2026-12-11-02', minted_at: '2026-12-11T03:01:00.000Z', persisted: true },
    });

    const { container } = render(() => <WalletSettings />);
    await waitFor(() =>
      expect(container.querySelector('#expiry-w-main-exempt_curfew')).not.toBeNull(),
    );

    const select = container.querySelector('#expiry-w-main-exempt_curfew') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'next_curfew' } });
    fireEvent.click(screen.getByRole('button', { name: 'Turn on Exempt from curfew' }));

    await waitFor(() => expect(screen.getByRole('alertdialog')).toBeDefined());
    fireEvent.input(screen.getByLabelText('Manual action note'), {
      target: { value: 'Overnight drain' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm enable' }));

    await waitFor(() =>
      expect(mockSetWalletOverride).toHaveBeenCalledWith('w-main', 'exempt_curfew', {
        enabled: true,
        expiry_mode: 'next_curfew',
        expires_at: null,
        reason: 'Overnight drain',
      }),
    );

    const undoBtn = await waitFor(() => {
      const btn = screen.getByRole('button', { name: 'Undo' }) as HTMLButtonElement;
      expect(btn.disabled).toBe(false);
      return btn;
    });
    fireEvent.click(undoBtn);
    await waitFor(() => expect(mockUndoWalletOverride).toHaveBeenCalledWith('audit-ovr-1'));
  });

  it('shows extra caution warning on Ignore 5-hour pace and renders Active-Overrides Banner', async () => {
    mockFetchWalletOverrides.mockResolvedValue({
      wallets: [
        {
          wallet_id: 'w-main',
          wallet_name: 'MAIN',
          switches: {
            exempt_curfew: {
              wallet_id: 'w-main',
              wallet_name: 'MAIN',
              switch_key: 'exempt_curfew',
              enabled: true,
              raw_enabled: true,
              expired: false,
              expiry_mode: 'manual',
              expires_at: null,
              reason: '',
              updated_at: '2026-12-11T03:00:00.000Z',
              updated_by_user_id: 'u-1',
              ruling_id: 'D-2026-12-11-01',
              last_audit_id: 'audit-banner-1',
            },
            exempt_daily_quota: {
              wallet_id: 'w-main',
              wallet_name: 'MAIN',
              switch_key: 'exempt_daily_quota',
              enabled: false,
              raw_enabled: false,
              expired: false,
              expiry_mode: 'manual',
              expires_at: null,
              reason: '',
              updated_at: null,
              updated_by_user_id: null,
              ruling_id: null,
              last_audit_id: null,
            },
            ignore_5h_pace: {
              wallet_id: 'w-main',
              wallet_name: 'MAIN',
              switch_key: 'ignore_5h_pace',
              enabled: false,
              raw_enabled: false,
              expired: false,
              expiry_mode: 'manual',
              expires_at: null,
              reason: '',
              updated_at: null,
              updated_by_user_id: null,
              ruling_id: null,
              last_audit_id: null,
            },
          },
        },
      ],
      active: [
        {
          wallet_id: 'w-main',
          wallet_name: 'MAIN',
          switch_key: 'exempt_curfew',
          enabled: true,
          raw_enabled: true,
          expired: false,
          expiry_mode: 'manual',
          expires_at: null,
          reason: '',
          updated_at: '2026-12-11T03:00:00.000Z',
          updated_by_user_id: 'u-1',
          ruling_id: 'D-2026-12-11-01',
          last_audit_id: 'audit-banner-1',
        },
      ],
      active_count: 1,
      published_at: '2026-12-11T03:00:00.000Z',
    });

    const { container } = render(() => <WalletSettings />);
    await waitFor(() => expect(container.textContent).toContain('Active overrides (1):'));
    expect(container.textContent).toContain('MAIN · Exempt from curfew (until turned off)');

    fireEvent.click(screen.getByRole('button', { name: 'Turn on Ignore 5-hour pace' }));
    await waitFor(() =>
      expect(screen.getByRole('alertdialog').textContent).toContain(
        'Caution: ignoring 5-hour pace',
      ),
    );
  });

  it('orders active wallets (OpenAI, Alibaba) first and tucks retired wallets behind Show retired toggle', async () => {
    mockFetchWallets.mockResolvedValue([
      { id: 'w-backup', name: 'BACKUP (Z.AI Pro)', color: 'orange', member_keys: [] },
      { id: 'w-main-zai', name: 'MAIN (Z.AI Max)', color: 'red', member_keys: [] },
      {
        id: 'w-alibaba',
        name: 'ALIBABA (Qwen)',
        color: 'violet',
        member_keys: [{ tenant_provider_id: 'tp-a', label: 'Alibaba', provider: 'qwen' }],
      },
      {
        id: 'w-openai',
        name: 'OpenAI',
        color: 'sky',
        member_keys: [{ tenant_provider_id: 'tp-o', label: 'Default', provider: 'openai' }],
      },
    ]);
    mockFetchWalletSettings.mockImplementation(async (id: string) => ({
      ...walletSettings,
      wallet_id: id,
    }));
    mockFetchWalletState.mockImplementation(async (id: string) => ({
      wallet_id: id,
      name: id,
      state: id === 'w-alibaba' ? 'parked_by_governor' : 'running',
      daily_left_pct: null,
      weekly_left_pct: null,
      read_at: null,
      numbers_stale: false,
      last_intent: null,
      keys_active: id !== 'w-alibaba',
    }));

    const { container } = render(() => <WalletSettings />);
    await waitFor(() => expect(container.querySelectorAll('.ws-card').length).toBe(2));
    const titles = Array.from(container.querySelectorAll('.ws-card__title')).map((el) =>
      (el.textContent ?? '').trim(),
    );
    expect(titles[0]).toContain('OpenAI');
    expect(titles[1]).toContain('ALIBABA');
    expect(container.textContent).not.toContain('BACKUP (Z.AI Pro)');

    // Filter to just Alibaba via tab
    fireEvent.click(screen.getByRole('tab', { name: 'Alibaba' }));
    await waitFor(() => expect(container.querySelectorAll('.ws-card').length).toBe(1));
    expect(container.querySelector('.ws-card__title')?.textContent).toContain('ALIBABA');

    // Reveal retired wallets
    fireEvent.click(screen.getByRole('button', { name: 'Show retired (2)' }));
    await waitFor(() => expect(container.querySelectorAll('.ws-card').length).toBe(4));
    expect(container.textContent).toContain('BACKUP (Z.AI Pro)');
  });
});

describe('LoadBalancer (Live Admission Monitor)', () => {
  it('renders live global concurrency KPIs, active provider pacing cards, and OpenAI gates', async () => {
    const { container } = render(() => <LoadBalancer />);
    await waitFor(() => expect(container.querySelectorAll('.adm-kpi').length).toBe(4));
    const text = container.textContent ?? '';
    expect(text).toContain('Admission monitor');
    expect(text).toContain('/ 22 target · 26 ceil');
    expect(text).toContain('4 slots reserved for voice');
    expect(text).toContain('OpenAI (Codex)');
    expect(text).toContain('Alibaba (Qwen)');
    expect(text).toContain('Astra max 1 · Luna max 4');
    expect(text).toContain('460,539');
    // Retired providers are hidden by default behind a toggle.
    expect(text).not.toContain('Z.AI Max (retired)');
    fireEvent.click(screen.getByRole('button', { name: /Show retired providers/i }));
    await waitFor(() => expect(container.textContent).toContain('Z.AI Max (retired)'));
  });

  it('surfaces active halts and refreshes telemetry on button click', async () => {
    mockGetAdmissionMonitor.mockResolvedValue({
      ...admissionMonitorFixture,
      active_halts: [
        {
          scope: 'label',
          name: 'Alibaba',
          until_iso: '2026-12-14T18:20:00Z',
          remaining_s: 180,
          reason: '429 backoff',
        },
      ],
    });
    const { container } = render(() => <LoadBalancer />);
    await waitFor(() => expect(container.textContent).toContain('429 backoff'));
    expect(container.textContent).toContain('clears in 3m 0s');
    const before = mockGetAdmissionMonitor.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(mockGetAdmissionMonitor.mock.calls.length).toBeGreaterThan(before));
  });

  it('shows the owner-only gate to a non-owner', async () => {
    mockGetWalletConsoleAccess.mockResolvedValue({ owner: false, available: true });
    render(() => <LoadBalancer />);
    await waitFor(() => expect(screen.getByText('Owner only')).toBeDefined());
    expect(mockGetAdmissionMonitor).not.toHaveBeenCalled();
  });
});

describe('DailyProgress', () => {
  it('renders Retena Quota App style active cards (CODEX, ALIBABA, GEMINI) and drops retired wallets + clutter', async () => {
    const { container } = render(() => <DailyProgress />);
    await waitFor(() =>
      expect(container.querySelectorAll('.dp-card').length).toBe(3),
    );
    const names = Array.from(container.querySelectorAll('.dp-card')).map((el) =>
      el.getAttribute('data-wallet'),
    );
    expect(names).toEqual(['OPENAI', 'ALIBABA', 'GEMINI']);
    const text = container.textContent ?? '';
    expect(text).toContain('CODEX (OpenAI Pro 100)');
    expect(text).toContain('ALIBABA (Qwen Personal Pro)');
    expect(text).toContain('GEMINI / Antigravity');
    expect(text).not.toContain('MAIN (Z.AI Max)');
    expect(text).not.toContain('Burn-meter gauge');
    expect(text).not.toContain('Weekly burn vs plan');
    expect(text).not.toContain('Ask the crew');
  });

  it('shows day % hero numbers, reserve bands (unlocked & locked), and clean Today vs Week/Month resets', async () => {
    const { container } = render(() => <DailyProgress />);
    await waitFor(() => expect(container.querySelectorAll('.dp-card').length).toBe(3));
    const text = container.textContent ?? '';
    expect(text).toContain('30%');
    expect(text).toContain('25%');
    expect(text).toContain('of today left');
    expect(text).toContain('Reserve +4.3% unlocked today');
    expect(text).toContain('Reserve 0.8% locked · ask to unlock');
    expect(text).toContain('Today resets');
    expect(text).toContain('Week resets');
    expect(text).toContain('Month resets');
    expect(text).toContain('Week 90% left');
    expect(text).toContain('Month 70% left');
    expect(container.querySelector('.dp-bar__reserve--unlocked')).not.toBeNull();
    expect(container.querySelector('.dp-bar__reserve--locked')).not.toBeNull();
  });

  it('toggles between Left today and Left overall hero measures', async () => {
    const { container } = render(() => <DailyProgress />);
    await waitFor(() => expect(container.querySelectorAll('.dp-card').length).toBe(3));
    fireEvent.click(screen.getByRole('tab', { name: 'Left overall' }));
    await waitFor(() => expect(container.textContent).toContain('of the month left'));
    expect(container.textContent).toContain('90%');
    expect(container.textContent).toContain('70%');
  });

  it('shows the owner-only gate to a non-owner', async () => {
    mockGetWalletConsoleAccess.mockResolvedValue({ owner: false, available: true });
    render(() => <DailyProgress />);
    await waitFor(() => expect(screen.getByText('Owner only')).toBeDefined());
    expect(mockGetPublicQuota).not.toHaveBeenCalled();
  });

  it('triggers 1-click manual reserve release for a wallet via setWalletOverride', async () => {
    mockFetchWalletOverrides.mockResolvedValue({
      wallets: [
        {
          wallet_id: 'w-alibaba',
          wallet_name: 'ALIBABA (Qwen)',
          switches: {
            release_reserve: {
              wallet_id: 'w-alibaba',
              wallet_name: 'ALIBABA (Qwen)',
              switch_key: 'release_reserve',
              enabled: false,
              raw_enabled: false,
              expired: false,
              expiry_mode: 'manual',
              expires_at: null,
              reason: '',
              updated_at: null,
              updated_by_user_id: null,
              ruling_id: null,
              last_audit_id: null,
            },
          },
        },
      ],
      active: [],
      active_count: 0,
      published_at: '2026-12-14T17:00:00Z',
    });
    mockSetWalletOverride.mockResolvedValue({
      override: {
        wallet_id: 'w-alibaba',
        wallet_name: 'ALIBABA (Qwen)',
        switch_key: 'release_reserve',
        enabled: true,
        raw_enabled: true,
        expired: false,
        expiry_mode: 'until_timestamp',
        expires_at: '2026-12-15T14:00:00Z',
        reason: 'Manual reserve release from Daily Progress',
        updated_at: '2026-12-14T17:01:00Z',
        updated_by_user_id: 'u-1',
        ruling_id: null,
        last_audit_id: 'audit-r1',
      },
      previous: { enabled: false },
      changed: true,
      audit_id: 'audit-r1',
      undo_token: 'audit-r1',
      ruling: null,
    });
    render(() => <DailyProgress />);
    const btn = await waitFor(() =>
      screen.getByRole('button', { name: "Release today's reserve" }),
    );
    fireEvent.click(btn);
    await waitFor(() =>
      expect(mockSetWalletOverride).toHaveBeenCalledWith(
        'w-alibaba',
        'release_reserve',
        expect.objectContaining({
          enabled: true,
          expiry_mode: 'until_timestamp',
          expires_at: '2026-12-15T14:00:00Z',
        }),
      ),
    );
  });

  it('renders independent per-wallet pace chips and 1-tap Bypass peak hours button on ALIBABA (RET-1448)', async () => {
    mockGetPublicQuota.mockResolvedValue({
      wallets: {},
      wallets_v2: [
        {
          name: 'OPENAI',
          display_name: 'CODEX (OpenAI Pro 100)',
          plan_name: 'ChatGPT Pro 100 / Codex',
          source: 'openai-codex',
          used_today_pct: 5,
          allowed_today_pct: 10,
          base_pct: 10,
          reserve_today_pct: 0,
          rollover_pct: 0,
          day_resets_at: '2026-12-31T22:00:00Z',
          five_h_used_pct: null,
          five_h_resets_at: null,
          five_h_rule: 'none',
          weekly_used_pct: 80,
          weekly_pct_left: 20,
          weekly_resets_at: '2027-01-04T22:00:00Z',
          pace: null,
          expected_left_pct: 57.14,
          margin_pct: -37.14,
          pace_gear: 'conserve',
          parked: false,
          stale: false,
          polled_at: '2026-12-30T00:00:00Z',
          limit_exposed: true,
          counter: null,
          note: null,
          published: true,
          left_overall_pct: 20,
          left_today_pct: 50,
          state: 'running',
          state_code: 'running',
        },
        {
          name: 'ALIBABA',
          display_name: 'ALIBABA (Qwen)',
          plan_name: 'Alibaba Token Plan',
          source: 'alibaba-credits',
          used_today_pct: 1,
          allowed_today_pct: 10,
          base_pct: 3.33,
          reserve_today_pct: 0,
          rollover_pct: 6.67,
          day_resets_at: '2026-12-31T16:00:00Z',
          five_h_used_pct: null,
          five_h_resets_at: null,
          five_h_rule: 'none',
          weekly_used_pct: 68,
          weekly_pct_left: 32,
          weekly_resets_at: '2027-01-05T16:00:00Z',
          pace: null,
          expected_left_pct: 20,
          margin_pct: 12,
          pace_gear: 'cruise',
          bypass_peak_hours: false,
          parked: false,
          stale: false,
          polled_at: '2026-12-30T00:00:00Z',
          limit_exposed: true,
          counter: null,
          note: null,
          published: true,
          left_overall_pct: 32,
          left_today_pct: 90,
          state: 'running',
          state_code: 'running',
        },
      ],
      tick_at: '2026-12-30T00:00:00Z',
      generated_at: '2026-12-30T00:00:00Z',
      stale: false,
      polled_at: '2026-12-30T00:00:00Z',
      ration_available: true,
      ration_unavailable_reason: null,
    });
    mockFetchWalletOverrides.mockResolvedValue({
      wallets: [
        {
          wallet_id: 'w-alibaba',
          wallet_name: 'ALIBABA (Qwen)',
          switches: {
            release_reserve: { enabled: false },
            exempt_curfew: { enabled: false },
            exempt_daily_quota: { enabled: false },
            bypass_peak_hours: { enabled: false },
            ignore_5h_pace: { enabled: false },
            priority_fast_mode: { enabled: false },
          },
        },
      ],
      active: [],
      active_count: 0,
      published_at: '2026-12-30T00:00:00Z',
    });
    mockSetWalletOverride.mockResolvedValue({ changed: true });

    render(() => <DailyProgress />);
    await waitFor(() => {
      expect(screen.getByText('Pace: Conserve')).toBeTruthy();
      expect(screen.getByText('Pace: Cruise')).toBeTruthy();
    });
    const peakBtn = screen.getByRole('button', { name: 'Bypass peak hours (20:00–10:00 AST)' });
    fireEvent.click(peakBtn);
    await waitFor(() =>
      expect(mockSetWalletOverride).toHaveBeenCalledWith(
        'w-alibaba',
        'bypass_peak_hours',
        expect.objectContaining({
          enabled: true,
          expiry_mode: 'until_daily_reset',
        }),
      ),
    );
  });
});
