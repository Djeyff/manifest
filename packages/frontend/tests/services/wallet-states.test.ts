import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  fetchWalletStates,
  refreshWalletStates,
  resetWalletStates,
  useWalletStates,
  WALLET_STATES_TTL_MS,
} from '../../src/services/api/wallet-states';
import { resetWalletOptionsCache } from '../../src/services/api/wallet-options';

/**
 * RET-776-C review round — the state pills are resilient and refreshable
 * (S2 and S3 of the RET-776-CR verdict).
 */

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function walletState(walletId: string, state: string) {
  return {
    wallet_id: walletId,
    name: walletId,
    state,
    daily_left_pct: 10,
    weekly_left_pct: 30,
    read_at: '2026-11-26T09:12:00.000Z',
    numbers_stale: false,
    last_intent: null,
    keys_active: true,
  };
}

let stateCalls = 0;

beforeEach(() => {
  resetWalletOptionsCache();
  resetWalletStates();
  stateCalls = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('wallet-states — one failing wallet never blanks the others', () => {
  it('a network failure on one wallet skips only that wallet', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/wallets/w-bad/state')) throw new TypeError('Failed to fetch');
        if (url.includes('/wallets/w-main/state')) {
          return json({ state: walletState('w-main', 'running') });
        }
        return json({ message: 'Not found' }, 404);
      }),
    );

    const states = await fetchWalletStates(['w-bad', 'w-main']);
    expect(states['w-main']?.state).toBe('running');
    expect(states['w-bad']).toBeUndefined();
  });

  it('a body that is not JSON skips only that wallet', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/wallets/w-bad/state')) {
          return new Response('not json at all', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/wallets/w-main/state')) {
          return json({ state: walletState('w-main', 'running') });
        }
        return json({ message: 'Not found' }, 404);
      }),
    );

    const states = await fetchWalletStates(['w-bad', 'w-main']);
    expect(states['w-main']?.state).toBe('running');
    expect(states['w-bad']).toBeUndefined();
  });
});

describe('wallet-states — the pills refresh', () => {
  it('refreshWalletStates() re-reads and publishes the new state', async () => {
    let current = 'running';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/quota-board')) {
          return json({
            wallets: [
              { wallet_id: 'w-main', name: 'MAIN', provider: 'zai', keys: [{ label: 'RCR' }] },
            ],
          });
        }
        if (url.includes('/wallets/w-main/state')) {
          stateCalls += 1;
          return json({ state: walletState('w-main', current) });
        }
        return json({ message: 'Not found' }, 404);
      }),
    );

    const states = useWalletStates();
    await vi.waitFor(() => {
      expect(states()['w-main']?.state).toBe('running');
    });

    current = 'paused_by_owner';
    await refreshWalletStates();
    await vi.waitFor(() => {
      expect(states()['w-main']?.state).toBe('paused_by_owner');
    });
  });

  it('a cache older than the TTL triggers a refetch', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/quota-board')) {
          return json({
            wallets: [
              { wallet_id: 'w-main', name: 'MAIN', provider: 'zai', keys: [{ label: 'RCR' }] },
            ],
          });
        }
        if (url.includes('/wallets/w-main/state')) {
          stateCalls += 1;
          return json({ state: walletState('w-main', 'running') });
        }
        return json({ message: 'Not found' }, 404);
      }),
    );

    const states = useWalletStates();
    await vi.waitFor(() => {
      expect(states()['w-main']?.state).toBe('running');
    });
    const first = stateCalls;

    // Inside the TTL: no refetch.
    useWalletStates();
    await vi.waitFor(() => {
      expect(stateCalls).toBe(first);
    });

    // Past the TTL: the next read refreshes.
    vi.advanceTimersByTime(WALLET_STATES_TTL_MS + 1_000);
    useWalletStates();
    await vi.waitFor(() => {
      expect(stateCalls).toBeGreaterThan(first);
    });
  });
});
