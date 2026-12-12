import {
  classifyPacerPriority,
  classifyWalletWatermark,
  computeWalletPaceDelay,
  resolveWalletPacerMode,
  selectBestWallet,
  WALLET_BASE_PACE_DELAY_MS,
  WALLET_HARD_FLOOR_PCT,
  WALLET_MAX_PACE_DELAY_MS,
  WALLET_PACER_MODE_ENV,
  WALLET_SOFT_DRAIN_PCT,
} from './wallet-pacer';

describe('wallet-pacer (RET-1211)', () => {
  describe('constants & resolveWalletPacerMode', () => {
    it('exports expected default constants', () => {
      expect(WALLET_PACER_MODE_ENV).toBe('MANIFEST_WALLET_PACER_MODE');
      expect(WALLET_SOFT_DRAIN_PCT).toBe(15);
      expect(WALLET_HARD_FLOOR_PCT).toBe(5);
      expect(WALLET_MAX_PACE_DELAY_MS).toBe(15_000);
      expect(WALLET_BASE_PACE_DELAY_MS).toBe(1_500);
    });

    it('resolves valid modes and fails safe to off for unknown/empty inputs', () => {
      expect(resolveWalletPacerMode('shadow')).toBe('shadow');
      expect(resolveWalletPacerMode(' ENFORCE ')).toBe('enforce');
      expect(resolveWalletPacerMode('off')).toBe('off');
      expect(resolveWalletPacerMode('')).toBe('off');
      expect(resolveWalletPacerMode(undefined)).toBe('off');
      expect(resolveWalletPacerMode(null)).toBe('off');
      expect(resolveWalletPacerMode('invalid-mode')).toBe('off');
    });
  });

  describe('classifyWalletWatermark', () => {
    it('classifies healthy, soft_drain, and hard_park around 15% and 5% thresholds', () => {
      expect(classifyWalletWatermark(100)).toBe('healthy');
      expect(classifyWalletWatermark(15.1)).toBe('healthy');
      expect(classifyWalletWatermark(15)).toBe('soft_drain');
      expect(classifyWalletWatermark(5.1)).toBe('soft_drain');
      expect(classifyWalletWatermark(5)).toBe('hard_park');
      expect(classifyWalletWatermark(0)).toBe('hard_park');
      expect(classifyWalletWatermark(-2)).toBe('hard_park');
    });

    it('supports custom watermark thresholds', () => {
      expect(classifyWalletWatermark(25, 25, 10)).toBe('soft_drain');
      expect(classifyWalletWatermark(26, 25, 10)).toBe('healthy');
      expect(classifyWalletWatermark(10, 25, 10)).toBe('hard_park');
    });

    it('fails open to healthy on non-finite values', () => {
      expect(classifyWalletWatermark(Number.NaN)).toBe('healthy');
      expect(classifyWalletWatermark(Number.POSITIVE_INFINITY)).toBe('healthy');
    });
  });

  describe('selectBestWallet', () => {
    it('picks the healthy wallet with the highest pctLeft / max(hoursToReset, 0.25)', () => {
      const winner = selectBestWallet([
        { label: 'slow-full', pctLeft: 90, hoursToReset: 10 }, // 9.0
        { label: 'fast-runway', pctLeft: 60, hoursToReset: 2 }, // 30.0
        { label: 'medium', pctLeft: 50, hoursToReset: 5 }, // 10.0
      ]);
      expect(winner).toBe('fast-runway');
    });

    it('clamps hoursToReset below at 0.25 to avoid division blowup near reset', () => {
      // clamped-a: 40 / 0.25 = 160; clamped-b: 50 / 0.25 = 200
      const winner = selectBestWallet([
        { label: 'clamped-a', pctLeft: 40, hoursToReset: 0.01 },
        { label: 'clamped-b', pctLeft: 50, hoursToReset: 0.1 },
      ]);
      expect(winner).toBe('clamped-b');
    });

    it('skips soft_drain, hard_park, paused, inactive, and non-finite wallets', () => {
      const winner = selectBestWallet([
        { label: 'paused-high', pctLeft: 99, hoursToReset: 0.5, paused: true },
        { label: 'inactive-high', pctLeft: 99, hoursToReset: 0.5, isActive: false },
        { label: 'soft-drain', pctLeft: 15, hoursToReset: 0.25 },
        { label: 'hard-park', pctLeft: 4, hoursToReset: 0.25 },
        { label: 'nan-wallet', pctLeft: Number.NaN, hoursToReset: 1 },
        { label: 'healthy-survivor', pctLeft: 20, hoursToReset: 4 },
      ]);
      expect(winner).toBe('healthy-survivor');
    });

    it('returns null when no healthy, active wallet is available', () => {
      expect(selectBestWallet([])).toBeNull();
      expect(
        selectBestWallet([
          { label: 'w1', pctLeft: 15, hoursToReset: 1 },
          { label: 'w2', pctLeft: 5, hoursToReset: 1 },
          { label: 'w3', pctLeft: 80, hoursToReset: 1, paused: true },
        ]),
      ).toBeNull();
    });

    it('balances across active lanes using /(runningCount + 1)', () => {
      // Equal runway (30%/hr), but MiniMax already has 10 active lanes while Alibaba has 1
      const winner = selectBestWallet([
        { label: 'RCR MM', pctLeft: 60, hoursToReset: 2, runningCount: 10 },
        { label: 'Alibaba', pctLeft: 60, hoursToReset: 2, runningCount: 1 },
      ]);
      expect(winner).toBe('Alibaba');
    });

    it('weights by burn deficit (sustainable - burnPctPerHour) / (runningCount + 1)', () => {
      // MiniMax: sustainable=30%/hr, burn=25%/hr -> deficit=5, active=2 -> 5/3 = 1.67
      // Alibaba: sustainable=15%/hr, burn=2%/hr  -> deficit=13, active=1 -> 13/2 = 6.5
      const winner = selectBestWallet([
        { label: 'RCR MM', pctLeft: 60, hoursToReset: 2, burnPctPerHour: 25, runningCount: 2 },
        { label: 'Alibaba', pctLeft: 60, hoursToReset: 4, burnPctPerHour: 2, runningCount: 1 },
      ]);
      expect(winner).toBe('Alibaba');
    });

    it('prefers positive-deficit wallets over over-burning wallets, and falls back smoothly when all over-burn', () => {
      const preferDeficit = selectBestWallet([
        { label: 'RCR MM', pctLeft: 90, hoursToReset: 3, burnPctPerHour: 40, runningCount: 0 }, // deficit -10
        { label: 'Alibaba', pctLeft: 30, hoursToReset: 3, burnPctPerHour: 5, runningCount: 2 }, // deficit +5
      ]);
      expect(preferDeficit).toBe('Alibaba');

      const allOverBurn = selectBestWallet([
        { label: 'RCR MM', pctLeft: 60, hoursToReset: 3, burnPctPerHour: 40, runningCount: 4 },
        { label: 'Alibaba', pctLeft: 60, hoursToReset: 3, burnPctPerHour: 25, runningCount: 1 },
      ]);
      expect(allOverBurn).toBe('Alibaba');
    });
  });

  describe('classifyPacerPriority', () => {
    it('classifies P0 callers (owner-answer, KaanAssistV2, OV, architects, cos-*, retena-prod)', () => {
      expect(classifyPacerPriority({ triggerHeader: 'owner-answer' })).toBe('P0');
      expect(classifyPacerPriority({ triggerHeader: 'owner-1572776073345634304' })).toBe('P0');
      expect(classifyPacerPriority({ tierName: 'KaanAssistV2' })).toBe('P0');
      expect(classifyPacerPriority({ agentName: 'kaanassistv2' })).toBe('P0');
      expect(classifyPacerPriority({ tierName: 'OV' })).toBe('P0');
      expect(classifyPacerPriority({ tierName: 'OV-Pro' })).toBe('P0');
      expect(classifyPacerPriority({ agentName: 'cr-architect' })).toBe('P0');
      expect(classifyPacerPriority({ agentName: 'ccr-architect' })).toBe('P0');
      expect(classifyPacerPriority({ agentName: 'cos-coordinator' })).toBe('P0');
      expect(classifyPacerPriority({ tierName: 'retena-prod' })).toBe('P0');
    });

    it('keeps P0 priority even when P1 signals like cardProgress >= 0.5 are present', () => {
      expect(
        classifyPacerPriority({
          agentName: 'cr-architect',
          priorityHeader: 'finisher',
          cardProgress: 0.9,
        }),
      ).toBe('P0');
    });

    it('classifies P1 callers (reviewers, integrators, finisher header, cardProgress >= 0.5)', () => {
      expect(classifyPacerPriority({ agentName: 'cr-reviewer' })).toBe('P1');
      expect(classifyPacerPriority({ agentName: 'ccr-reviewer' })).toBe('P1');
      expect(classifyPacerPriority({ agentName: 'cr-integrator' })).toBe('P1');
      expect(classifyPacerPriority({ agentName: 'ccr-integrator' })).toBe('P1');
      expect(classifyPacerPriority({ priorityHeader: ' finisher ' })).toBe('P1');
      expect(classifyPacerPriority({ cardProgress: 0.5 })).toBe('P1');
      expect(classifyPacerPriority({ cardProgress: 0.85 })).toBe('P1');
    });

    it('classifies remaining volume workers as P2', () => {
      expect(classifyPacerPriority()).toBe('P2');
      expect(classifyPacerPriority({})).toBe('P2');
      expect(classifyPacerPriority({ agentName: 'cr-coder', cardProgress: 0.49 })).toBe('P2');
      expect(classifyPacerPriority({ tierName: 'hermes-volume', triggerHeader: 'cron' })).toBe('P2');
    });
  });

  describe('computeWalletPaceDelay', () => {
    it('never throttles P0 or P1 callers even when heavily over budget', () => {
      const p0 = computeWalletPaceDelay({
        triggerHeader: 'owner-42',
        pctLeft: 10,
        hoursToReset: 5,
        burnPctPerMin: 5,
      });
      expect(p0.priority).toBe('P0');
      expect(p0.delayMs).toBe(0);
      expect(p0.reason).toBe('priority_exempt');

      const p1 = computeWalletPaceDelay({
        agentName: 'cr-reviewer',
        pctLeft: 10,
        hoursToReset: 5,
        burnPctPerMin: 5,
      });
      expect(p1.priority).toBe('P1');
      expect(p1.delayMs).toBe(0);
      expect(p1.reason).toBe('priority_exempt');
    });

    it('fails open (0ms) on missing or non-finite telemetry', () => {
      expect(computeWalletPaceDelay({ agentName: 'worker' })).toMatchObject({
        delayMs: 0,
        priority: 'P2',
        reason: 'missing_telemetry',
      });
      expect(
        computeWalletPaceDelay({
          agentName: 'worker',
          pctLeft: Number.NaN,
          hoursToReset: 2,
          burnPctPerMin: 1,
        }),
      ).toMatchObject({ delayMs: 0, reason: 'missing_telemetry' });
      expect(
        computeWalletPaceDelay({
          agentName: 'worker',
          pctLeft: 50,
          hoursToReset: 0,
          burnPctPerMin: 1,
        }),
      ).toMatchObject({ delayMs: 0, reason: 'missing_telemetry' });
      expect(
        computeWalletPaceDelay({
          agentName: 'worker',
          pctLeft: 50,
          hoursToReset: 2,
          burnPctPerMin: -0.1,
        }),
      ).toMatchObject({ delayMs: 0, reason: 'missing_telemetry' });
    });

    it('returns 0ms when burn rate is at or below sustainable rate (D-2026-12-06-01)', () => {
      // 60% over 1 hour = 1.0 %/min sustainable
      const under = computeWalletPaceDelay({
        agentName: 'cr-coder',
        pctLeft: 60,
        hoursToReset: 1,
        burnPctPerMin: 0.8,
      });
      expect(under).toEqual({
        delayMs: 0,
        priority: 'P2',
        reason: 'under_budget',
        sustainableRatePctPerMin: 1,
        burnRatio: 0.8,
      });

      const exact = computeWalletPaceDelay({
        agentName: 'cr-coder',
        pctLeft: 60,
        hoursToReset: 1,
        burnPctPerMin: 1.0,
      });
      expect(exact.delayMs).toBe(0);
      expect(exact.reason).toBe('under_budget');
      expect(exact.burnRatio).toBe(1);
    });

    it('scales delay smoothly and proportionally when over budget, clamped at 15_000 ms', () => {
      // 60% over 1 hour => sustainable = 1.0 %/min
      const at150 = computeWalletPaceDelay({
        agentName: 'cr-coder',
        pctLeft: 60,
        hoursToReset: 1,
        burnPctPerMin: 1.5,
      });
      expect(at150).toEqual({
        delayMs: 750,
        priority: 'P2',
        reason: 'over_budget',
        sustainableRatePctPerMin: 1,
        burnRatio: 1.5,
      });

      const at200 = computeWalletPaceDelay({
        agentName: 'cr-coder',
        pctLeft: 60,
        hoursToReset: 1,
        burnPctPerMin: 2.0,
      });
      expect(at200.delayMs).toBe(WALLET_BASE_PACE_DELAY_MS);
      expect(at200.reason).toBe('over_budget');

      const capped = computeWalletPaceDelay({
        agentName: 'cr-coder',
        pctLeft: 60,
        hoursToReset: 1,
        burnPctPerMin: 25.0,
      });
      expect(capped.delayMs).toBe(WALLET_MAX_PACE_DELAY_MS);
      expect(capped.burnRatio).toBe(25);
      expect(capped.reason).toBe('over_budget');
    });

    it('caps at maxDelayMs when pctLeft is 0 and burn rate is positive', () => {
      const exhausted = computeWalletPaceDelay({
        agentName: 'cr-coder',
        pctLeft: 0,
        hoursToReset: 2,
        burnPctPerMin: 0.5,
      });
      expect(exhausted.delayMs).toBe(WALLET_MAX_PACE_DELAY_MS);
      expect(exhausted.reason).toBe('over_budget');
    });
  });
});
