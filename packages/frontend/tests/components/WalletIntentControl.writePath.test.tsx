import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, fireEvent, waitFor, screen } from '@solidjs/testing-library';
import WalletIntentControl from '../../src/components/wallet-console/WalletIntentControl';
import type { WalletAuditRow, WalletState } from '../../src/services/api/wallet-settings';

/**
 * RET-776-C review round — the WRITE PATH pinned by tests (B2 of the
 * RET-776-CR verdict).
 *
 * Every test here fails when the write path changes: the action that is
 * sent, the body that is sent, the method, the in-flight guard, the refusal
 * that is shown, the focus that moves in and the focus that comes back, and
 * the source of the state that is rendered.
 */

interface RouteResult {
  status: number;
  body: unknown;
}

type Handler = (url: string, init?: RequestInit) => RouteResult | Promise<RouteResult>;

let routes: Record<string, Handler> = {};
let calls: Array<{ url: string; method: string; body: string | undefined }> = [];

function mockFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      const key = Object.keys(routes).find((path) => url.includes(path));
      if (!key) return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 });
      const result = await routes[key]!(url, init);
      return new Response(JSON.stringify(result.body), {
        status: result.status,
        headers: { 'Content-Type': 'application/json' },
      });
    }),
  );
}

function state(overrides: Partial<WalletState> = {}): WalletState {
  return {
    wallet_id: 'w-main',
    name: 'MAIN',
    state: 'running',
    daily_left_pct: 42,
    weekly_left_pct: 71,
    read_at: '2026-11-26T09:12:00.000Z',
    numbers_stale: false,
    last_intent: null,
    keys_active: true,
    ...overrides,
  };
}

const AUDIT: WalletAuditRow[] = [];

const INTENT_OK = {
  changed: true,
  action: 'pause',
  accounts: ['acc-1'],
  intent: { action: 'pause', actor: 'owner-1', reason: null, at: '2026-11-26T09:30:00.000Z' },
  audit_id: 'audit-9',
  ruling: { id: 'r-9', minted_at: '2026-11-26T09:30:00.000Z', persisted: true },
  state: state({ state: 'paused_by_owner' }),
};

beforeEach(() => {
  routes = {};
  calls = [];
  mockFetch();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Render the control with a live state and wait for the first read. */
async function renderControl(live: WalletState, access: { owner: boolean; available?: boolean } = {
  owner: true,
  available: true,
}) {
  routes['/state'] = () => ({ status: 200, body: { state: live } });
  routes['/settings/audit'] = () => ({ status: 200, body: { audit: AUDIT } });
  const result = render(() => (
    <WalletIntentControl walletId="w-main" walletName="MAIN" access={access} />
  ));
  await waitFor(() => {
    expect(screen.queryByText('Reading wallet state…')).toBeNull();
  });
  return result;
}

describe('WalletIntentControl — the write path is pinned', () => {
  it('unpause sends a POST whose body is exactly {"action":"resume"}', async () => {
    routes['/state'] = () => ({ status: 200, body: { state: state({ state: 'paused_by_owner' }) } });
    routes['/settings/audit'] = () => ({ status: 200, body: { audit: AUDIT } });
    routes['/intent'] = () => ({ status: 200, body: { ...INTENT_OK, action: 'resume' } });

    render(() => (
      <WalletIntentControl walletId="w-main" walletName="MAIN" access={{ owner: true }} />
    ));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Unpause wallet' })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Unpause wallet' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, unpause this wallet' }));

    await waitFor(() => {
      expect(calls.some((call) => call.url.includes('/intent'))).toBe(true);
    });
    const post = calls.find((call) => call.url.includes('/intent'))!;
    expect(post.method).toBe('POST');
    expect(post.url).toContain('/wallets/w-main/intent');
    expect(JSON.parse(post.body!)).toEqual({ action: 'resume' });
  });

  it('all three buttons are disabled while the POST is pending', async () => {
    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    routes['/state'] = () => ({ status: 200, body: { state: state() } });
    routes['/settings/audit'] = () => ({ status: 200, body: { audit: AUDIT } });
    routes['/intent'] = async () => {
      await pending;
      return { status: 200, body: INTENT_OK };
    };

    const { container } = render(() => (
      <WalletIntentControl walletId="w-main" walletName="MAIN" access={{ owner: true }} />
    ));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Pause wallet' })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Pause wallet' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, pause this wallet' }));

    await waitFor(() => {
      expect(calls.some((call) => call.url.includes('/intent'))).toBe(true);
    });
    const buttons = Array.from(container.querySelectorAll('button')) as HTMLButtonElement[];
    // The trigger, Cancel and the confirm button.
    expect(buttons.length).toBe(3);
    for (const button of buttons) expect(button.disabled).toBe(true);

    release?.();
  });

  it('a 403 on the POST path shows the owner-only sentence', async () => {
    routes['/state'] = () => ({ status: 200, body: { state: state() } });
    routes['/settings/audit'] = () => ({ status: 200, body: { audit: AUDIT } });
    routes['/intent'] = () => ({ status: 403, body: { message: 'Forbidden' } });

    render(() => (
      <WalletIntentControl walletId="w-main" walletName="MAIN" access={{ owner: true }} />
    ));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Pause wallet' })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Pause wallet' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, pause this wallet' }));

    await waitFor(() => {
      expect(
        screen.getByText('Only the workspace owner can pause or unpause wallets.'),
      ).toBeTruthy();
    });
  });

  it('the focus moves into the dialog when it opens', async () => {
    await renderControl(state({ state: 'running' }));

    const trigger = screen.getByRole('button', { name: 'Pause wallet' }) as HTMLButtonElement;
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = screen.getByRole('dialog');
    await waitFor(() => {
      expect(dialog.contains(document.activeElement)).toBe(true);
    });
  });

  it('the rendered state comes from the re-read GET, not from the POST body', async () => {
    // The POST answers "paused", the re-read answers "running": the panel
    // must follow the GET.
    routes['/state'] = () => ({ status: 200, body: { state: state({ state: 'running' }) } });
    routes['/settings/audit'] = () => ({ status: 200, body: { audit: AUDIT } });
    routes['/intent'] = () => ({ status: 200, body: INTENT_OK });

    render(() => (
      <WalletIntentControl walletId="w-main" walletName="MAIN" access={{ owner: true }} />
    ));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Pause wallet' })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Pause wallet' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, pause this wallet' }));

    await waitFor(() => {
      expect(calls.some((call) => call.url.includes('/intent'))).toBe(true);
    });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Pause wallet' })).toBeTruthy();
    });
    // The POST body said paused — the panel must not believe it.
    expect(screen.queryByRole('button', { name: 'Unpause wallet' })).toBeNull();
    expect(screen.queryByText('Paused by owner')).toBeNull();
  });

  it('the control refreshes the wallet-state pills after a successful POST', async () => {
    routes['/state'] = () => ({ status: 200, body: { state: state({ state: 'running' }) } });
    routes['/settings/audit'] = () => ({ status: 200, body: { audit: AUDIT } });
    routes['/intent'] = () => ({ status: 200, body: INTENT_OK });
    routes['/quota-board'] = () => ({ status: 200, body: { wallets: [] } });

    render(() => (
      <WalletIntentControl walletId="w-main" walletName="MAIN" access={{ owner: true }} />
    ));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Pause wallet' })).toBeTruthy();
    });
    expect(calls.some((call) => call.url.includes('/quota-board'))).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Pause wallet' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, pause this wallet' }));

    await waitFor(() => {
      expect(calls.some((call) => call.url.includes('/quota-board'))).toBe(true);
    });
  });

  it('the stale note shows when read_at is null', async () => {
    await renderControl(state({ state: 'running', read_at: null }));

    expect(
      screen.getByText(/These numbers are older than the server's own freshness window/),
    ).toBeTruthy();
  });

  it('focus returns to the trigger after the confirm resolves', async () => {
    routes['/state'] = () => ({ status: 200, body: { state: state({ state: 'running' }) } });
    routes['/settings/audit'] = () => ({ status: 200, body: { audit: AUDIT } });
    routes['/intent'] = () => ({ status: 200, body: INTENT_OK });

    render(() => (
      <WalletIntentControl walletId="w-main" walletName="MAIN" access={{ owner: true }} />
    ));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Pause wallet' })).toBeTruthy();
    });

    const trigger = screen.getByRole('button', { name: 'Pause wallet' }) as HTMLButtonElement;
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'Yes, pause this wallet' }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(document.activeElement).toBe(trigger);
  });
});

describe('WalletIntentControl — a non-owner fires no owner-only read', () => {
  it('access owner:false issues no read at all', async () => {
    routes['/state'] = () => ({ status: 200, body: { state: state() } });
    routes['/settings/audit'] = () => ({ status: 200, body: { audit: AUDIT } });

    const { container } = render(() => (
      <WalletIntentControl
        walletId="w-main"
        walletName="MAIN"
        access={{ owner: false, available: true }}
      />
    ));

    await waitFor(() => {
      expect(container.querySelector('.wc-panel')).toBeNull();
    });
    expect(calls.filter((call) => call.url.includes('/state'))).toHaveLength(0);
    expect(calls.filter((call) => call.url.includes('/settings/audit'))).toHaveLength(0);
  });

  it('an undefined access issues no read at all', async () => {
    routes['/state'] = () => ({ status: 200, body: { state: state() } });
    routes['/settings/audit'] = () => ({ status: 200, body: { audit: AUDIT } });

    const { container } = render(() => (
      <WalletIntentControl walletId="w-main" walletName="MAIN" access={undefined} />
    ));

    await waitFor(() => {
      expect(container.querySelector('.wc-panel')).toBeNull();
    });
    expect(calls.filter((call) => call.url.includes('/state'))).toHaveLength(0);
    expect(calls.filter((call) => call.url.includes('/settings/audit'))).toHaveLength(0);
  });
});
