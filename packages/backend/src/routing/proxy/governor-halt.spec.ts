import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { checkGovernorWalletHalt, resetGovernorHaltCacheForTests } from './governor-halt';

describe('checkGovernorWalletHalt', () => {
  let dir: string;
  const origGov = process.env.MANIFEST_WALLET_GOVERNOR_FILE;
  const origOv = process.env.MANIFEST_COCKPIT_OVERRIDES_FILE;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gov-halt-'));
    process.env.MANIFEST_WALLET_GOVERNOR_FILE = join(dir, 'wallet-governor.json');
    process.env.MANIFEST_COCKPIT_OVERRIDES_FILE = join(dir, 'cockpit-overrides-v2.json');
    resetGovernorHaltCacheForTests();
  });

  afterEach(() => {
    if (origGov === undefined) delete process.env.MANIFEST_WALLET_GOVERNOR_FILE;
    else process.env.MANIFEST_WALLET_GOVERNOR_FILE = origGov;
    if (origOv === undefined) delete process.env.MANIFEST_COCKPIT_OVERRIDES_FILE;
    else process.env.MANIFEST_COCKPIT_OVERRIDES_FILE = origOv;
    resetGovernorHaltCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  it('halts OpenAI when daily_quota_exhausted and Quick-burn is OFF, while exempting live voice agents', () => {
    const nowMs = Date.parse('2026-12-26T20:00:00.000Z');
    writeFileSync(
      process.env.MANIFEST_WALLET_GOVERNOR_FILE!,
      JSON.stringify({
        generated_at_epoch: nowMs / 1000 - 10,
        wallets: {
          openai: {
            status: 'hard_park',
            allow: false,
            halt: true,
            weekly_pct_left: 75.0,
            reason: 'daily_quota_exhausted',
            daily: {
              base_pct: 10.0,
              rollover_pct: 0.0,
              reserve_locked_pct: 4.09,
              today_allocation_pct: 9.55,
              today_used_pct: 25.0,
              today_left_pct: 0.0,
            },
          },
          alibaba: { status: 'healthy', allow: true, halt: false },
        },
      }),
    );

    expect(checkGovernorWalletHalt('openai', { agentName: 'retenacontrolroom' }, nowMs)).toEqual({
      halted: true,
      wallet: 'openai',
      reason: 'daily_quota_exhausted',
    });
    expect(checkGovernorWalletHalt('qwen', { agentName: 'retenacontrolroom' }, nowMs)).toBeNull();
    expect(checkGovernorWalletHalt('openai', { agentName: 'kaanassistv2' }, nowMs)).toBeNull();
  });

  it('unblocks OpenAI in 0ms when exempt_daily_quota is toggled ON in cockpit-overrides-v2.json, and re-locks in 0ms when turned OFF', () => {
    const nowMs = Date.parse('2026-12-26T20:00:00.000Z');
    writeFileSync(
      process.env.MANIFEST_WALLET_GOVERNOR_FILE!,
      JSON.stringify({
        generated_at_epoch: nowMs / 1000 - 5,
        wallets: {
          openai: {
            status: 'hard_park',
            allow: false,
            halt: true,
            weekly_pct_left: 75.0,
            reason: 'daily_quota_exhausted',
          },
        },
      }),
    );
    writeFileSync(
      process.env.MANIFEST_COCKPIT_OVERRIDES_FILE!,
      JSON.stringify({
        active_overrides: {
          openai: {
            exempt_daily_quota: {
              active: true,
              expires_at: '2026-12-26T22:49:04.000Z',
            },
          },
        },
      }),
    );

    resetGovernorHaltCacheForTests();
    expect(checkGovernorWalletHalt('openai', { agentName: 'retenacontrolroom' }, nowMs)).toBeNull();

    // Also accepts the exact boolean `true` shape written by WalletOverridesService
    writeFileSync(
      process.env.MANIFEST_COCKPIT_OVERRIDES_FILE!,
      JSON.stringify({
        active_overrides: {
          openai: {
            release_reserve: true,
            exempt_daily_quota: true,
          },
        },
      }),
    );
    resetGovernorHaltCacheForTests();
    expect(checkGovernorWalletHalt('openai', { agentName: 'retenacontrolroom' }, nowMs)).toBeNull();

    // Now simulate governor having published reason=exempt_daily_quota, then owner clicks Restore daily cap (OFF)
    writeFileSync(
      process.env.MANIFEST_WALLET_GOVERNOR_FILE!,
      JSON.stringify({
        generated_at_epoch: nowMs / 1000 - 5,
        wallets: {
          openai: {
            status: 'healthy',
            allow: true,
            halt: false,
            weekly_pct_left: 74.0,
            reason: 'exempt_daily_quota',
            daily: {
              base_pct: 10.0,
              rollover_pct: 0.0,
              reserve_unlocked_pct: 4.09,
              today_used_pct: 26.0,
            },
          },
        },
      }),
    );
    writeFileSync(
      process.env.MANIFEST_COCKPIT_OVERRIDES_FILE!,
      JSON.stringify({ active_overrides: {} }),
    );
    resetGovernorHaltCacheForTests();
    expect(checkGovernorWalletHalt('openai', { agentName: 'retenacontrolroom' }, nowMs)).toEqual({
      halted: true,
      wallet: 'openai',
      reason: 'daily_quota_exhausted',
    });
  });

  it('enforces 0ms expiry using switch_expiries even when boolean active_overrides is still true on disk', () => {
    const expIso = '2026-12-27T22:23:46.000Z';
    const expMs = Date.parse(expIso);
    const beforeMs = expMs - 1;
    const afterMs = expMs + 1;

    writeFileSync(
      process.env.MANIFEST_WALLET_GOVERNOR_FILE!,
      JSON.stringify({
        generated_at_epoch: expMs / 1000 - 10,
        wallets: {
          openai: {
            status: 'healthy',
            allow: true,
            halt: false,
            weekly_pct_left: 70.0,
            reason: 'exempt_daily_quota',
            daily: {
              base_pct: 10.0,
              rollover_pct: 0.0,
              reserve_unlocked_pct: 0.0,
              today_used_pct: 25.0,
            },
          },
        },
      }),
    );
    writeFileSync(
      process.env.MANIFEST_COCKPIT_OVERRIDES_FILE!,
      JSON.stringify({
        updated_at: '2026-12-27T02:00:00.000Z',
        active_overrides: {
          openai: {
            release_reserve: false,
            exempt_daily_quota: true,
            exempt_curfew: false,
            ignore_5h_pace: false,
          },
        },
        switch_expiries: {
          openai: {
            release_reserve: null,
            exempt_daily_quota: expIso,
            exempt_curfew: null,
            ignore_5h_pace: null,
            priority_fast_mode: null,
          },
        },
      }),
    );

    resetGovernorHaltCacheForTests();
    expect(
      checkGovernorWalletHalt('openai', { agentName: 'retenacontrolroom' }, beforeMs),
    ).toBeNull();

    resetGovernorHaltCacheForTests();
    expect(checkGovernorWalletHalt('openai', { agentName: 'retenacontrolroom' }, afterMs)).toEqual({
      halted: true,
      wallet: 'openai',
      reason: 'daily_quota_exhausted',
    });
  });
});
