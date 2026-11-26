import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { postWalletIntent } from '../../src/services/api/wallet-settings.js';

/**
 * RET-776-C review round — the intent POST is pinned (B2, item 5 of the
 * RET-776-CR verdict): the URL, the method and the exact JSON body.
 */

interface Call {
  url: string;
  method: string;
  body: unknown;
}

let calls: Call[] = [];

beforeEach(() => {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return {
        ok: true,
        status: 200,
        json: async () => ({ changed: true, action: 'pause' }),
      } as unknown as Response;
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('postWalletIntent — the wire contract', () => {
  it('POSTs to /wallets/<id>/intent', async () => {
    await postWalletIntent('w-main', 'pause');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.endsWith('/wallets/w-main/intent')).toBe(true);
    expect(calls[0]!.method).toBe('POST');
  });

  it('sends exactly {"action","reason"} when a reason is given', async () => {
    await postWalletIntent('w-main', 'pause', 'the provider is down');
    expect(Object.keys(calls[0]!.body as object).sort()).toEqual(['action', 'reason']);
    expect(calls[0]!.body).toEqual({ action: 'pause', reason: 'the provider is down' });
  });

  it('sends exactly {"action"} when there is no reason', async () => {
    await postWalletIntent('w-main', 'resume');
    expect(Object.keys(calls[0]!.body as object)).toEqual(['action']);
    expect(calls[0]!.body).toEqual({ action: 'resume' });
  });
});
