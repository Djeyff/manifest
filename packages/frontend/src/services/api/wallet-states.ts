import { createSignal } from 'solid-js';
import { fetchWalletState, type WalletState } from './wallet-settings.js';
import { fetchWalletOptions } from './wallet-options.js';

/**
 * The live state of every wallet the owner can pick in the tier builder
 * (RET-776-C, architect decision DC1).
 *
 * The tier-builder dropdowns show a READ-ONLY state pill. They never offer a
 * pause/unpause button: an action inside a tier form control would read as
 * "editing the tier".
 *
 * The state route is owner-only, so a non-owner simply gets an empty map and
 * no pill is rendered — the same gate the settings surface uses.
 */

const [statesSignal, setStatesSignal] = createSignal<Record<string, WalletState>>({});
let started = false;

/** How long a read of the wallet states stays fresh inside a session. */
export const WALLET_STATES_TTL_MS = 60_000;

/** When the states were last read (epoch ms). 0 = never read in this session. */
let lastFetchAt = 0;

/**
 * Read the state of every wallet the server knows about.
 *
 * One wallet failing (403 for a non-owner, 404 while the feature is off, a
 * transport hiccup, a body that is not JSON) must not blank the rest: each
 * wallet is read on its own and a failure of ANY kind only skips that wallet.
 */
export async function fetchWalletStates(walletIds: string[]): Promise<Record<string, WalletState>> {
  const entries = await Promise.all(
    walletIds.map(async (id) => {
      try {
        return [id, await fetchWalletState(id)] as const;
      } catch {
        // A refusal — or a transport failure, or a body that is not JSON — is
        // not a failure of the page: skip this wallet and keep the others.
        return null;
      }
    }),
  );
  const out: Record<string, WalletState> = {};
  for (const entry of entries) if (entry) out[entry[0]] = entry[1];
  return out;
}

/**
 * Re-read every wallet state and publish it.
 *
 * Called after every successful pause/unpause intent, so the tier-builder
 * pill never shows a state the owner has already changed.
 */
export async function refreshWalletStates(): Promise<void> {
  try {
    // A FRESH read: the shared wallet-options cache is 30 s old at most, and
    // a refresh that reuses it would publish the states of the wrong list.
    const options = await fetchWalletOptions();
    const states = await fetchWalletStates(options.map((option) => option.wallet_id));
    setStatesSignal(states);
  } catch {
    // A failed refresh keeps the last known states rather than blanking them.
  } finally {
    lastFetchAt = Date.now();
  }
}

/**
 * Reactive map of wallet id → live state.
 *
 * The first call starts the live read; a later call re-reads when the cache
 * has grown older than the TTL, so the pills never go stale inside a session.
 */
export function useWalletStates(): () => Record<string, WalletState> {
  if (!started) {
    started = true;
    void refreshWalletStates();
  } else if (Date.now() - lastFetchAt > WALLET_STATES_TTL_MS) {
    void refreshWalletStates();
  }
  return statesSignal;
}

/** Test seam: drop the cached states and the one-shot start. */
export function resetWalletStates(): void {
  started = false;
  lastFetchAt = 0;
  setStatesSignal({});
}
