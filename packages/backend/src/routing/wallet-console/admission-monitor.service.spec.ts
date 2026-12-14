import { ForbiddenException } from '@nestjs/common';
import { AdmissionMonitorService, normalizeAdmissionStatus } from './admission-monitor.service';
import type { WalletConsoleService } from './wallet-console.service';

describe('normalizeAdmissionStatus', () => {
  const NOW = Date.parse('2026-12-14T18:15:00Z');

  it('normalizes live mnfs-admission /status telemetry with active providers first and active halts', () => {
    const raw = {
      service: 'mnfs-admission',
      version: 'ret395-2.13',
      uptime_s: 4265,
      held_429_now: 1,
      config: {
        target: 22,
        ceiling: 26,
        queue_max: 64,
        queue_wait_max_ms: 90000,
        voice_reserved_slots: 4,
        openai_conc: { enabled: true, max_astra: 1, max_luna: 4, wait_s: 30 },
        openai_budget: {
          enabled: true,
          pct_throttle: 10.5,
          throttle_ms: 3000,
          pct_no_bg: 11.5,
          pct_owner_only: 12.5,
          pct_hard_stop: 14.2,
        },
        pacing: {
          policy: {
            enabled: true,
            mtime_iso: '2026-12-14T17:17:17Z',
            reloads: 3,
            error: '',
            provider_inflight: { openai: 2, alibaba: 1 },
            providers: {
              'zai-max': { paced: true, target: 5, slot_gap_ms: 500, limit: 5 },
              alibaba: { paced: false, target: 20, slot_gap_ms: 0, limit: 22 },
              openai: { paced: false, target: 5, slot_gap_ms: 0, limit: 22 },
              mm: { paced: false, target: 20, slot_gap_ms: 0, limit: 22 },
            },
          },
        },
      },
      accounts: {
        mnfs: {
          in_flight: 3,
          halted: false,
          stop_active: false,
          last_error_code: '1302',
          queue_waiting: { voice: 0, owner: 1, default: 2 },
          voice: { admitted: 12, queued: 1, max_wait_ms: 420, last_wait_ms: 110 },
          label_halts: {
            Alibaba: Math.floor((NOW + 120_000) / 1000),
          },
          account_halts: {},
        },
      },
      totals: {
        admitted: 460539,
        queued: 189833,
        owner_admitted: 3119,
        rejected_queue_full: 4627,
        rejected_queue_wait: 1641,
        held_429: 2091,
        held_429_released: 2370,
        held_429_expired: 1214,
        account_ration_rejected: 17454,
        ration_prehalt_denied: 8831,
        curfew_rejected: 281,
        psm_rejected: 1069,
        openai_budget_throttled: 299,
        openai_budget_rejected_80: 0,
        openai_budget_rejected_85: 929,
        openai_budget_rejected_100: 70,
        openai_conc_rejected: 0,
        ov_dedupe_hits: 1,
        ghost_blocked: 23,
      },
    };

    const snap = normalizeAdmissionStatus(raw, NOW);
    expect(snap.available).toBe(true);
    expect(snap.uptime_s).toBe(4265);
    expect(snap.global).toMatchObject({
      in_flight: 3,
      target: 22,
      ceiling: 26,
      voice_reserved_slots: 4,
      queue_waiting: { voice: 0, owner: 1, default: 2, total: 3 },
      held_429_now: 1,
      halted: false,
    });
    expect(snap.providers.map((p) => p.key)).toEqual(['openai', 'alibaba', 'zai-max', 'mm']);
    expect(snap.providers[0]).toMatchObject({
      key: 'openai',
      active_wallet: true,
      in_flight: 2,
      target: 5,
      limit: 22,
      paced: false,
    });
    expect(snap.active_halts).toHaveLength(1);
    expect(snap.active_halts[0]).toMatchObject({
      scope: 'label',
      name: 'Alibaba',
      remaining_s: 120,
    });
    expect(snap.openai_gates).toMatchObject({
      max_astra: 1,
      max_luna: 4,
      pct_hard_stop: 14.2,
      throttled: 299,
      rejected_owner_only: 929,
    });
  });
});

describe('AdmissionMonitorService', () => {
  it('enforces owner access before fetching status', async () => {
    const consoleSvc = {
      assertOwner: jest.fn(async () => {
        throw new ForbiddenException('Only the tenant owner');
      }),
    } as unknown as WalletConsoleService;
    const svc = new AdmissionMonitorService(consoleSvc);
    await expect(svc.status('t-1', 'non-owner')).rejects.toThrow(ForbiddenException);
  });

  it('returns available:false cleanly when admission proxy is unreachable', async () => {
    const consoleSvc = {
      assertOwner: jest.fn(async () => undefined),
    } as unknown as WalletConsoleService;
    const prevUrl = process.env.MANIFEST_ADMISSION_STATUS_URL;
    process.env.MANIFEST_ADMISSION_STATUS_URL = 'http://127.0.0.1:1/status';
    try {
      const svc = new AdmissionMonitorService(consoleSvc);
      const res = await svc.status('t-1', 'owner-1');
      expect(res.available).toBe(false);
      expect(res.error).toBeTruthy();
      expect(res.providers).toEqual([]);
    } finally {
      if (prevUrl === undefined) delete process.env.MANIFEST_ADMISSION_STATUS_URL;
      else process.env.MANIFEST_ADMISSION_STATUS_URL = prevUrl;
    }
  });
});
