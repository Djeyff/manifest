import { Injectable } from '@nestjs/common';
import { WalletConsoleService } from './wallet-console.service';

export interface AdmissionProviderRow {
  key: string;
  label: string;
  active_wallet: boolean;
  in_flight: number;
  target: number;
  limit: number;
  paced: boolean;
  slot_gap_ms: number;
}

export interface AdmissionActiveHalt {
  scope: 'label' | 'account';
  name: string;
  until_iso: string | null;
  remaining_s: number | null;
  reason: string | null;
}

export interface AdmissionOpenAiGates {
  conc_enabled: boolean;
  max_astra: number;
  max_luna: number;
  conc_wait_s: number;
  budget_enabled: boolean;
  pct_throttle: number;
  throttle_ms: number;
  pct_no_bg: number;
  pct_owner_only: number;
  pct_hard_stop: number;
  throttled: number;
  rejected_no_bg: number;
  rejected_owner_only: number;
  rejected_hard_stop: number;
  conc_rejected: number;
}

export interface AdmissionMonitorSnapshot {
  available: boolean;
  fetched_at: string;
  error: string | null;
  service: string | null;
  version: string | null;
  uptime_s: number | null;
  global: {
    in_flight: number;
    target: number;
    ceiling: number;
    voice_reserved_slots: number;
    queue_waiting: {
      voice: number;
      owner: number;
      default: number;
      total: number;
    };
    queue_max: number;
    queue_wait_max_ms: number;
    held_429_now: number;
    halted: boolean;
    stop_active: boolean;
    last_error_code: string | null;
  } | null;
  policy: {
    enabled: boolean;
    mtime_iso: string | null;
    reloads: number;
    error: string | null;
  } | null;
  providers: AdmissionProviderRow[];
  openai_gates: AdmissionOpenAiGates | null;
  active_halts: AdmissionActiveHalt[];
  totals: {
    admitted: number;
    queued: number;
    owner_admitted: number;
    voice_admitted: number;
    voice_queued: number;
    voice_last_wait_ms: number;
    voice_max_wait_ms: number;
    rejected_queue_full: number;
    rejected_queue_wait: number;
    held_429: number;
    held_429_released: number;
    held_429_expired: number;
    account_ration_rejected: number;
    ration_prehalt_denied: number;
    curfew_rejected: number;
    psm_rejected: number;
    ov_dedupe_hits: number;
    ghost_blocked: number;
  } | null;
}

const ACTIVE_PROVIDERS = new Set(['openai', 'alibaba']);
const PROVIDER_ORDER = ['openai', 'alibaba', 'zai-max', 'zai-pro', 'mm'];
const PROVIDER_LABELS: Record<string, string> = {
  openai: 'OpenAI (Codex)',
  alibaba: 'Alibaba (Qwen)',
  'zai-max': 'Z.AI Max (retired)',
  'zai-pro': 'Z.AI Pro (retired)',
  mm: 'MiniMax (retired)',
};

function num(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function parseHaltMap(
  map: unknown,
  scope: 'label' | 'account',
  nowMs: number,
): AdmissionActiveHalt[] {
  const out: AdmissionActiveHalt[] = [];
  for (const [name, rawVal] of Object.entries(rec(map))) {
    if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
      const untilMs = rawVal > 1e12 ? rawVal : rawVal * 1000;
      const remS = Math.max(0, Math.round((untilMs - nowMs) / 1000));
      if (remS <= 0) continue;
      out.push({
        scope,
        name,
        until_iso: new Date(untilMs).toISOString(),
        remaining_s: remS,
        reason: null,
      });
    } else if (rawVal && typeof rawVal === 'object') {
      const o = rec(rawVal);
      const epoch = num(o.until ?? o.halted_until ?? o.expires_at, 0);
      const untilIso =
        str(o.until_iso) ??
        (epoch > 0 ? new Date(epoch > 1e12 ? epoch : epoch * 1000).toISOString() : null);
      const untilMs = untilIso ? Date.parse(untilIso) : NaN;
      const remS = Number.isFinite(untilMs)
        ? Math.max(0, Math.round((untilMs - nowMs) / 1000))
        : null;
      if (remS !== null && remS <= 0) continue;
      out.push({
        scope,
        name,
        until_iso: untilIso,
        remaining_s: remS,
        reason: str(o.reason ?? o.code),
      });
    }
  }
  return out;
}

/** Pure normalizer for `mnfs-admission` `/status` JSON. */
export function normalizeAdmissionStatus(
  rawInput: unknown,
  nowMs: number = Date.now(),
): AdmissionMonitorSnapshot {
  const fetchedAt = new Date(nowMs).toISOString();
  const raw = rec(rawInput);
  const cfg = rec(raw.config);
  const pacing = rec(cfg.pacing);
  const policy = rec(pacing.policy);
  const policyProviders = rec(policy.providers);
  const providerInflight = rec(policy.provider_inflight);
  const accounts = rec(raw.accounts);
  const mnfs = rec(accounts.mnfs);
  const qw = rec(mnfs.queue_waiting);
  const voice = rec(mnfs.voice);
  const totals = rec(raw.totals);
  const oaiConc = rec(cfg.openai_conc);
  const oaiBudget = rec(cfg.openai_budget);

  const qVoice = num(qw.voice);
  const qOwner = num(qw.owner);
  const qDefault = num(qw.default);

  const providerKeys = new Set<string>([
    ...Object.keys(policyProviders),
    ...Object.keys(providerInflight),
  ]);
  const providers: AdmissionProviderRow[] = [...providerKeys]
    .map((key) => {
      const p = rec(policyProviders[key]);
      const lower = key.toLowerCase();
      return {
        key,
        label: PROVIDER_LABELS[lower] ?? key,
        active_wallet: ACTIVE_PROVIDERS.has(lower),
        in_flight: num(providerInflight[key]),
        target: num(p.target, num(cfg.target)),
        limit: num(p.limit, num(cfg.ceiling)),
        paced: Boolean(p.paced),
        slot_gap_ms: num(p.slot_gap_ms),
      };
    })
    .sort((a, b) => {
      const ia = PROVIDER_ORDER.indexOf(a.key.toLowerCase());
      const ib = PROVIDER_ORDER.indexOf(b.key.toLowerCase());
      const ra = ia < 0 ? PROVIDER_ORDER.length : ia;
      const rb = ib < 0 ? PROVIDER_ORDER.length : ib;
      return ra - rb || a.key.localeCompare(b.key);
    });

  const activeHalts = [
    ...parseHaltMap(mnfs.label_halts, 'label', nowMs),
    ...parseHaltMap(mnfs.account_halts, 'account', nowMs),
  ];

  return {
    available: true,
    fetched_at: fetchedAt,
    error: null,
    service: str(raw.service) ?? 'mnfs-admission',
    version: str(raw.version),
    uptime_s: typeof raw.uptime_s === 'number' ? raw.uptime_s : null,
    global: {
      in_flight: num(mnfs.in_flight),
      target: num(cfg.target),
      ceiling: num(cfg.ceiling),
      voice_reserved_slots: num(cfg.voice_reserved_slots),
      queue_waiting: {
        voice: qVoice,
        owner: qOwner,
        default: qDefault,
        total: qVoice + qOwner + qDefault,
      },
      queue_max: num(cfg.queue_max),
      queue_wait_max_ms: num(cfg.queue_wait_max_ms),
      held_429_now: num(raw.held_429_now),
      halted: Boolean(mnfs.halted),
      stop_active: Boolean(mnfs.stop_active),
      last_error_code: str(mnfs.last_error_code),
    },
    policy: {
      enabled: Boolean(policy.enabled),
      mtime_iso: str(policy.mtime_iso),
      reloads: num(policy.reloads),
      error: str(policy.error),
    },
    providers,
    openai_gates: {
      conc_enabled: Boolean(oaiConc.enabled),
      max_astra: num(oaiConc.max_astra),
      max_luna: num(oaiConc.max_luna),
      conc_wait_s: num(oaiConc.wait_s),
      budget_enabled: Boolean(oaiBudget.enabled),
      pct_throttle: num(oaiBudget.pct_throttle),
      throttle_ms: num(oaiBudget.throttle_ms),
      pct_no_bg: num(oaiBudget.pct_no_bg),
      pct_owner_only: num(oaiBudget.pct_owner_only),
      pct_hard_stop: num(oaiBudget.pct_hard_stop),
      throttled: num(totals.openai_budget_throttled),
      rejected_no_bg: num(totals.openai_budget_rejected_80),
      rejected_owner_only: num(totals.openai_budget_rejected_85),
      rejected_hard_stop: num(totals.openai_budget_rejected_100),
      conc_rejected: num(totals.openai_conc_rejected),
    },
    active_halts: activeHalts,
    totals: {
      admitted: num(totals.admitted),
      queued: num(totals.queued),
      owner_admitted: num(totals.owner_admitted),
      voice_admitted: num(voice.admitted),
      voice_queued: num(voice.queued),
      voice_last_wait_ms: num(voice.last_wait_ms),
      voice_max_wait_ms: num(voice.max_wait_ms),
      rejected_queue_full: num(totals.rejected_queue_full),
      rejected_queue_wait: num(totals.rejected_queue_wait),
      held_429: num(totals.held_429),
      held_429_released: num(totals.held_429_released),
      held_429_expired: num(totals.held_429_expired),
      account_ration_rejected: num(totals.account_ration_rejected),
      ration_prehalt_denied: num(totals.ration_prehalt_denied),
      curfew_rejected: num(totals.curfew_rejected),
      psm_rejected: num(totals.psm_rejected),
      ov_dedupe_hits: num(totals.ov_dedupe_hits),
      ghost_blocked: num(totals.ghost_blocked),
    },
  };
}

@Injectable()
export class AdmissionMonitorService {
  constructor(private readonly console: WalletConsoleService) {}

  async status(tenantId: string, userId: string | null): Promise<AdmissionMonitorSnapshot> {
    await this.console.assertOwner(tenantId, userId);

    const url = (process.env.MANIFEST_ADMISSION_STATUS_URL ?? 'http://mnfs:2099/status').trim();
    const nowMs = Date.now();
    try {
      const res = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(2500),
      });
      if (!res.ok) {
        return this.unavailable(nowMs, `Admission proxy returned HTTP ${res.status}`);
      }
      const data: unknown = await res.json();
      return normalizeAdmissionStatus(data, nowMs);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Admission proxy unreachable';
      return this.unavailable(nowMs, msg);
    }
  }

  private unavailable(nowMs: number, error: string): AdmissionMonitorSnapshot {
    return {
      available: false,
      fetched_at: new Date(nowMs).toISOString(),
      error,
      service: 'mnfs-admission',
      version: null,
      uptime_s: null,
      global: null,
      policy: null,
      providers: [],
      openai_gates: null,
      active_halts: [],
      totals: null,
    };
  }
}
