import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@solidjs/testing-library';
import { MetaProvider } from '@solidjs/meta';
import Quota, { toneByLeft } from '../../src/pages/Quota';
import type { PublicQuotaFeed, PublicQuotaWalletV2 } from '../../src/services/api/public-quota';

/**
 * RET-811-A — the public /quota WALLET CARDS.
 *
 * One card per wallet (MAIN, BACKUP, MM, GEMINI), three bars each, the day
 * maths spelled out, and the Gemini card served from OUR counter (never an
 * invented percentage). No per-key rows anywhere on the main view.
 */

const CARDS: PublicQuotaWalletV2[] = [
  {
    name: 'MAIN',
    plan_name: 'GLM Coding Max',
    source: 'zai-coding-plan',
    used_today_pct: 14.4,
    allowed_today_pct: 14.4,
    base_pct: 10,
    reserve_today_pct: 0.4,
    rollover_pct: 4,
    day_resets_at: '2026-11-22T23:13:10.000Z',
    five_h_used_pct: 40,
    five_h_resets_at: '2026-11-22T20:10:00.000Z',
    five_h_rule: 'min-across-wallet-keys (lowest 5h headroom wins; unread keys excluded)',
    weekly_used_pct: 28.4,
    weekly_pct_left: 71.6,
    weekly_resets_at: '2026-11-27T23:13:10.000Z',
    pace: 'ON_PACE',
    parked: false,
    stale: false,
    polled_at: '2026-11-22T14:00:00.000Z',
    limit_exposed: true,
    counter: null,
    note: null,
  },
  {
    name: 'BACKUP',
    plan_name: 'GLM Coding Pro',
    source: 'zai-coding-plan',
    used_today_pct: 6.9,
    allowed_today_pct: 14.2,
    base_pct: 10,
    reserve_today_pct: 0.2,
    rollover_pct: 4,
    day_resets_at: '2026-11-22T22:44:13.000Z',
    five_h_used_pct: 60,
    five_h_resets_at: '2026-11-22T20:10:00.000Z',
    five_h_rule: 'min-across-wallet-keys (lowest 5h headroom wins; unread keys excluded)',
    weekly_used_pct: 83,
    weekly_pct_left: 17,
    weekly_resets_at: '2026-11-27T22:44:13.000Z',
    pace: 'FAST',
    parked: false,
    stale: false,
    polled_at: '2026-11-22T14:00:00.000Z',
    limit_exposed: true,
    counter: null,
    note: null,
  },
  {
    name: 'MM',
    plan_name: 'MiniMax token plan',
    source: 'minimax-token-plan',
    used_today_pct: 5.1,
    allowed_today_pct: 11.5,
    base_pct: 10,
    reserve_today_pct: 0.5,
    rollover_pct: 1,
    day_resets_at: '2026-11-23T12:06:01.000Z',
    five_h_used_pct: null,
    five_h_resets_at: null,
    five_h_rule: 'min-across-wallet-keys (lowest 5h headroom wins; unread keys excluded)',
    weekly_used_pct: 9,
    weekly_pct_left: 91,
    weekly_resets_at: '2026-12-06T12:06:01.000Z',
    pace: 'SLOW',
    parked: true,
    stale: true,
    polled_at: '2026-11-22T13:00:00.000Z',
    limit_exposed: true,
    counter: null,
    note: null,
  },
  {
    name: 'GEMINI',
    plan_name: 'Google AI Pro $20',
    source: 'google-ai-pro',
    used_today_pct: null,
    allowed_today_pct: null,
    base_pct: null,
    reserve_today_pct: null,
    rollover_pct: null,
    day_resets_at: null,
    five_h_used_pct: null,
    five_h_resets_at: null,
    five_h_rule: 'counter-only (no provider quota window exposed)',
    weekly_used_pct: null,
    weekly_pct_left: null,
    weekly_resets_at: null,
    pace: null,
    parked: false,
    stale: false,
    polled_at: '2026-11-22T14:00:00.000Z',
    limit_exposed: false,
    counter: { today: 12, five_h: 4, week: 45 },
    note: 'Google AI Pro exposes no quota percentage here — showing our own request counter',
  },
];

const FEED: PublicQuotaFeed = {
  wallets: {
    MAIN: {
      name: 'MAIN',
      display_name: 'MAIN',
      source: 'zai-coding-plan',
      parked: false,
      halted: false,
      used_today_pct: 14.4,
      allowed_today_pct: 14.4,
      weekly_pct_left: 71.6,
      weekly_reset_at: null,
      five_h_pct_left: 60,
      five_h_reset_at: null,
      weekly_spent_pct: 28.4,
      day_number: 2,
      day_index: 1,
      day_start_utc: '10:05',
      week_reset_at: '2026-11-27T23:13:10.000Z',
      ration_model: 'owner-v3',
      pace: 'ON_PACE',
      pace_pct_per_h: 0.8,
      projected_end_pct: 28.8,
      working_hours_left: 1.5,
      projection: 'at this pace: 14.0% left at curfew',
      formula: {
        label: 'allowed today',
        base_pct: 10,
        reserve_pct: 0.4,
        rollover_pool_pct: 4,
        floor_pct: 71.6,
        allowed_today_pct: 14.4,
      },
      stale: false,
      polled_at: '2026-11-22T14:00:00.000Z',
      published: true,
      note: null,
      color: 'indigo',
    },
    MM: {
      name: 'MM',
      display_name: 'MM',
      source: 'minimax-token-plan',
      parked: true,
      halted: false,
      used_today_pct: 5.1,
      allowed_today_pct: 11.5,
      weekly_pct_left: 91,
      weekly_reset_at: null,
      five_h_pct_left: null,
      five_h_reset_at: null,
      weekly_spent_pct: 9,
      pace: 'SLOW',
      pace_pct_per_h: 0.31,
      projected_end_pct: 9.8,
      working_hours_left: 1.5,
      projection: 'at this pace: 5.9% left at curfew',
      formula: {
        label: 'allowed today',
        base_pct: 10,
        reserve_pct: 0.5,
        rollover_pool_pct: 1,
        floor_pct: 91,
        allowed_today_pct: 11.5,
      },
      stale: true,
      polled_at: '2026-11-22T13:00:00.000Z',
      published: true,
      note: null,
      color: 'amber',
    },
    BACKUP: {
      name: 'BACKUP',
      display_name: 'BACKUP',
      source: 'zai-coding-plan',
      parked: false,
      halted: false,
      used_today_pct: 6.9,
      allowed_today_pct: 14.2,
      weekly_pct_left: 17,
      weekly_reset_at: null,
      five_h_pct_left: 40,
      five_h_reset_at: null,
      weekly_spent_pct: 83,
      pace: 'FAST',
      pace_pct_per_h: 2.1,
      projected_end_pct: 95.1,
      working_hours_left: 1.5,
      projection: 'at this pace: line reached in ~0.6h',
      formula: {
        label: 'allowed today',
        base_pct: 10,
        reserve_pct: 0.2,
        rollover_pool_pct: 4,
        floor_pct: 17,
        allowed_today_pct: 14.2,
      },
      stale: false,
      polled_at: '2026-11-22T14:00:00.000Z',
      published: true,
      note: null,
      color: 'sky',
    },
  },
  wallets_v2: CARDS,
  tick_at: '2026-11-22T18:00:00.000Z',
  generated_at: '2026-11-22T14:00:05.000Z',
  stale: true,
  polled_at: '2026-11-22T14:00:00.000Z',
  ration_available: true,
  ration_unavailable_reason: null,
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function stubFeed(feed: PublicQuotaFeed) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      json: async () => feed,
    })),
  );
}

describe('Quota cards (RET-811-A)', () => {
  it('renders one card per wallet in the owner order: MAIN, BACKUP, MM, GEMINI', async () => {
    stubFeed(FEED);
    render(() => (
      <MetaProvider>
        <Quota />
      </MetaProvider>
    ));

    await waitFor(() => expect(screen.getByText('MAIN')).toBeTruthy());

    const cards = Array.from(document.querySelectorAll('section[data-wallet]'));
    expect(cards.map((c) => c.getAttribute('data-wallet'))).toEqual([
      'MAIN',
      'BACKUP',
      'MM',
      'GEMINI',
    ]);
    // Plan chip per card.
    expect(screen.getByText('GLM Coding Max')).toBeTruthy();
    expect(screen.getByText('GLM Coding Pro')).toBeTruthy();
    expect(screen.getByText('MiniMax token plan')).toBeTruthy();
    expect(screen.getByText('Google AI Pro $20')).toBeTruthy();
  });

  it('spells the day maths out on the Today bar and shows the locked reserve', async () => {
    stubFeed(FEED);
    render(() => (
      <MetaProvider>
        <Quota />
      </MetaProvider>
    ));
    await waitFor(() => expect(screen.getByText('MAIN')).toBeTruthy());

    const main = document.querySelector('section[data-wallet="MAIN"]');
    const caption = main?.querySelector('.pq-bar__caption')?.textContent ?? '';
    expect(caption).toContain('10.0% base');
    expect(caption).toContain('0.4% reserve');
    expect(caption).toContain('4.0% rollover');
    expect(caption).toContain('allowed 14.4%');
    expect(caption).toContain('reserve today 0.4%');
    expect(caption).toContain('day resets');
  });

  it('shows three bars per card (Today, 5 hours, Week) and never a per-key row', async () => {
    stubFeed(FEED);
    render(() => (
      <MetaProvider>
        <Quota />
      </MetaProvider>
    ));
    await waitFor(() => expect(screen.getByText('MAIN')).toBeTruthy());

    const main = document.querySelector('section[data-wallet="MAIN"]')!;
    const labels = Array.from(main.querySelectorAll('.pq-bar__label')).map((l) => l.textContent);
    expect(labels).toEqual(['Today', '5 hours', 'Week']);
    // The tick mark at the allowed share on the Today bar.
    expect(main.querySelector('.pq-bar__tick')).toBeTruthy();
    // No key labels anywhere on the main view.
    expect(document.body.textContent).not.toContain('RCR');
    expect(document.body.textContent).not.toContain('CCR');
  });

  it('colour is driven by what is LEFT — a parked wallet is grey and keeps its numbers', async () => {
    stubFeed(FEED);
    render(() => (
      <MetaProvider>
        <Quota />
      </MetaProvider>
    ));
    await waitFor(() => expect(screen.getByText('MAIN')).toBeTruthy());

    // BACKUP: 17% of the week left -> under 30, so the bar is amber or red.
    const backup = document.querySelector('section[data-wallet="BACKUP"]')!;
    const weekBar = backup.querySelectorAll('.pq-bar__track')[2];
    expect(
      weekBar.className.includes('pq-bar--warn') || weekBar.className.includes('pq-bar--bad'),
    ).toBe(true);

    // MM is parked: the PARKED chip and a grey bar, numbers still visible.
    const mm = document.querySelector('section[data-wallet="MM"]')!;
    expect(mm.className).toContain('pq-card--parked');
    expect(mm.querySelector('.pq-bar--flat')).toBeTruthy();
    expect(mm.textContent).toContain('5.1%');
    expect(screen.getAllByText('PARKED').length).toBeGreaterThan(0);
  });

  it('a stale card gets an orange outline and the last update stamp', async () => {
    stubFeed(FEED);
    render(() => (
      <MetaProvider>
        <Quota />
      </MetaProvider>
    ));
    await waitFor(() => expect(screen.getByText('MAIN')).toBeTruthy());

    const mm = document.querySelector('section[data-wallet="MM"]')!;
    expect(mm.className).toContain('pq-card--stale');
    expect(mm.textContent).toContain('last update');
    expect(screen.getAllByText('STALE').length).toBeGreaterThan(0);
  });

  it('GEMINI shows OUR counter, never an invented percentage', async () => {
    stubFeed(FEED);
    render(() => (
      <MetaProvider>
        <Quota />
      </MetaProvider>
    ));
    await waitFor(() => expect(screen.getByText('GEMINI')).toBeTruthy());

    const gemini = document.querySelector('section[data-wallet="GEMINI"]')!;
    expect(gemini.textContent).toContain('Our request counter');
    expect(gemini.textContent).toContain('12');
    // No percentage is rendered for Gemini.
    expect(gemini.textContent).not.toContain('%');
  });

  it('the header carries the title, the update stamp and the footer promise', async () => {
    stubFeed(FEED);
    render(() => (
      <MetaProvider>
        <Quota />
      </MetaProvider>
    ));
    await waitFor(() => expect(screen.getByText('MAIN')).toBeTruthy());

    expect(screen.getByText('Retena quota')).toBeTruthy();
    expect(document.body.textContent).toContain('auto every 30 s');
    expect(screen.getByText('Settings')).toBeTruthy();
    expect(screen.getByText('Refresh')).toBeTruthy();
    expect(
      screen.getByText(/Public keyless feed - auto-refresh 30 s - no accounts or tokens on device/),
    ).toBeTruthy();
  });

  it('falls back to the v1 map when the backend has no wallets_v2 — never blanks', async () => {
    const legacyFeed: PublicQuotaFeed = { ...FEED, wallets_v2: undefined };
    stubFeed(legacyFeed);
    render(() => (
      <MetaProvider>
        <Quota />
      </MetaProvider>
    ));
    await waitFor(() =>
      expect(document.querySelectorAll('section[data-wallet]').length).toBe(3),
    );

    const cards = Array.from(document.querySelectorAll('section[data-wallet]'));
    expect(cards.map((c) => c.getAttribute('data-wallet'))).toEqual(['MAIN', 'BACKUP', 'MM']);
  });

  it('keeps serving the page shell when the feed fetch fails — never blanks', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network down');
      }),
    );
    render(() => (
      <MetaProvider>
        <Quota />
      </MetaProvider>
    ));

    await waitFor(() => expect(screen.getByText(/The quota feed could not be read/)).toBeTruthy());
    expect(screen.getByText('Retena quota')).toBeTruthy();
  });
});

describe('Quota card maths on the LIVE governor shape (RET-811-F1)', () => {
  const liveMain = {
    base_pct: 10,
    reserve_today_pct: 4.285714,
    rollover_pct: 10.601459,
    allowed_today_pct: 19.077029,
  };

  const withMain = (over: Partial<(typeof CARDS)[number]>) => ({
    ...FEED,
    wallets_v2: CARDS.map((c) => (c.name === 'MAIN' ? { ...c, ...over } : c)),
  });

  it('never renders a non-holding equation and always shows the reserve', async () => {
    stubFeed(withMain(liveMain));
    render(() => (
      <MetaProvider>
        <Quota />
      </MetaProvider>
    ));
    await waitFor(() => expect(screen.getByText('MAIN')).toBeTruthy());

    const caption =
      document.querySelector('section[data-wallet="MAIN"] .pq-bar__caption')?.textContent ?? '';
    // the governor's terms are shown...
    expect(caption).toContain('10.0% base');
    expect(caption).toContain('4.3% reserve');
    expect(caption).toContain('10.6% rollover');
    // ...but they do NOT sum to the allowed line here, so NO equation.
    expect(caption).not.toContain('= allowed');
    expect(caption).toContain('allowed 19.1%');
    expect(caption).toContain('governor line');
  });

  it('never prints an equation that does not hold AS PRINTED (rounding)', async () => {
    // raw terms sum to allowed, but the PRINTED (1 dp) terms do not:
    // 10.0 + 4.3 + 11.4 = 25.7 != 25.6 — the owner must not read that.
    stubFeed(
      withMain({
        base_pct: 10,
        reserve_today_pct: 4.285714,
        rollover_pct: 11.355708,
        allowed_today_pct: 25.641422,
      }),
    );
    render(() => (
      <MetaProvider>
        <Quota />
      </MetaProvider>
    ));
    await waitFor(() => expect(screen.getByText('MAIN')).toBeTruthy());

    const caption =
      document.querySelector('section[data-wallet="MAIN"] .pq-bar__caption')?.textContent ?? '';
    expect(caption).toContain('10.0% base');
    expect(caption).toContain('4.3% reserve');
    expect(caption).toContain('11.4% rollover');
    expect(caption).not.toContain('= allowed');
    expect(caption).toContain('allowed 25.6%');
    expect(caption).toContain('governor line');
  });

  it('prints the equation only when the terms sum to the allowed line', async () => {
    stubFeed(
      withMain({ ...liveMain, allowed_today_pct: 10 + 4.285714 + 10.601459 }),
    );
    render(() => (
      <MetaProvider>
        <Quota />
      </MetaProvider>
    ));
    await waitFor(() => expect(screen.getByText('MAIN')).toBeTruthy());

    const caption =
      document.querySelector('section[data-wallet="MAIN"] .pq-bar__caption')?.textContent ?? '';
    expect(caption).toContain('10.0% base + 4.3% reserve + 10.6% rollover = allowed 24.9%');
    expect(caption).not.toContain('governor line');
  });

  it('the colour tiers are pinned: 30 ok, 29.9 warn, 10 warn, 9.9 bad', () => {
    expect(toneByLeft(30, false)).toBe('ok');
    expect(toneByLeft(29.9, false)).toBe('warn');
    expect(toneByLeft(10, false)).toBe('warn');
    expect(toneByLeft(9.9, false)).toBe('bad');
    expect(toneByLeft(100, true)).toBe('flat');
  });

  it('a governor-halted wallet shows the HALTED chip', async () => {
    const haltedFeed: PublicQuotaFeed = {
      ...FEED,
      wallets: {
        ...FEED.wallets,
        MAIN: { ...FEED.wallets.MAIN, halted: true, parked: false },
      },
    };
    stubFeed(haltedFeed);
    render(() => (
      <MetaProvider>
        <Quota />
      </MetaProvider>
    ));
    await waitFor(() => expect(screen.getByText('MAIN')).toBeTruthy());
    expect(screen.getAllByText('HALTED').length).toBeGreaterThan(0);
  });
});

/**
 * RET-811-F2 — the POD ration shape rendered.
 *
 * The POD copy of the ration file publishes the RET-670-V4.2 "room" model:
 * no chained reserve/rollover fields, so the card carries
 * spendable - room as the reserve and the top-level pool as the rollover.
 * The printed terms are NOT the ceiling there (the room model's allowed line
 * is the governor's usable_pct), so the caption must NOT print `=` — it
 * names the governor line instead. Numbers from quota-v2-sample-POD.json
 * (the real feed() against the POD fixture).
 */
describe('Quota cards on the POD ration shape (RET-811-F2)', () => {
  const podCard = (over: Partial<PublicQuotaWalletV2>): PublicQuotaWalletV2 => ({
    name: 'MAIN',
    plan_name: 'GLM Coding Max',
    source: 'zai-coding-plan',
    used_today_pct: null,
    allowed_today_pct: null,
    base_pct: null,
    reserve_today_pct: null,
    rollover_pct: null,
    day_resets_at: null,
    five_h_used_pct: 40,
    five_h_resets_at: '2026-11-30T04:00:00.000Z',
    five_h_rule: 'min-across-wallet-keys (lowest 5h headroom wins; unread keys excluded)',
    weekly_used_pct: 12.4196,
    weekly_pct_left: 71.6,
    weekly_resets_at: '2026-12-05T10:00:00.000Z',
    pace: 'ON_PACE',
    parked: false,
    stale: false,
    polled_at: '2026-11-30T00:10:00.000Z',
    limit_exposed: true,
    counter: null,
    note: null,
    ...over,
  });

  const POD_CARDS: PublicQuotaWalletV2[] = [
    podCard({
      name: 'MAIN',
      plan_name: 'GLM Coding Max',
      used_today_pct: 0.486502,
      allowed_today_pct: 13.057931,
      base_pct: 10,
      reserve_today_pct: 0,
      rollover_pct: 0,
      day_resets_at: '2026-11-30T23:13:10Z',
      weekly_used_pct: 12.4196,
      weekly_pct_left: 71.6,
    }),
    podCard({
      name: 'BACKUP',
      plan_name: 'GLM Coding Pro',
      used_today_pct: 0.18906,
      allowed_today_pct: 26.617632,
      base_pct: 10,
      reserve_today_pct: 0,
      rollover_pct: 19.149086,
      day_resets_at: '2026-11-30T22:44:13Z',
      weekly_used_pct: 0.3133,
      weekly_pct_left: 80,
    }),
    podCard({
      name: 'MM',
      plan_name: 'MiniMax token plan',
      source: 'minimax-token-plan',
      used_today_pct: 15.646727,
      allowed_today_pct: 14.932441,
      base_pct: 10,
      reserve_today_pct: 4.285714,
      rollover_pct: 0,
      day_resets_at: '2026-11-30T12:06:01Z',
      weekly_used_pct: 11.5374,
      weekly_pct_left: 90,
      pace: null,
    }),
    {
      ...CARDS[3],
    },
  ];

  const POD_FEED: PublicQuotaFeed = {
    ...FEED,
    wallets: {
      MAIN: {
        ...FEED.wallets.MAIN,
        halted: false,
        used_today_pct: 0.486502,
        allowed_today_pct: 13.057931,
      },
      BACKUP: {
        ...FEED.wallets.BACKUP,
        halted: false,
        used_today_pct: 0.18906,
        allowed_today_pct: 26.617632,
      },
      MM: {
        ...FEED.wallets.MM,
        parked: false,
        halted: true,
        used_today_pct: 15.646727,
        allowed_today_pct: 14.932441,
      },
    },
    wallets_v2: POD_CARDS,
  };

  it('MAIN: 10.0 + 0.0 + 0.0 with NO equation — the pod terms are not the ceiling', async () => {
    stubFeed(POD_FEED);
    render(() => (
      <MetaProvider>
        <Quota />
      </MetaProvider>
    ));
    await waitFor(() => expect(screen.getByText('MAIN')).toBeTruthy());

    const caption =
      document.querySelector('section[data-wallet="MAIN"] .pq-bar__caption')?.textContent ?? '';
    expect(caption).toContain('10.0% base + 0.0% reserve + 0.0% rollover · allowed 13.1%');
    expect(caption).toContain('governor line');
    expect(caption).not.toContain('= allowed');
    expect(caption).toContain('reserve today 0.0%');
    expect(caption).toContain('day resets');
  });

  it('BACKUP: the pool rollover rides along (19.1) and still no equation', async () => {
    stubFeed(POD_FEED);
    render(() => (
      <MetaProvider>
        <Quota />
      </MetaProvider>
    ));
    await waitFor(() => expect(screen.getByText('MAIN')).toBeTruthy());

    const caption =
      document.querySelector('section[data-wallet="BACKUP"] .pq-bar__caption')?.textContent ?? '';
    expect(caption).toContain('10.0% base + 0.0% reserve + 19.1% rollover · allowed 26.6%');
    expect(caption).toContain('governor line');
    expect(caption).not.toContain('= allowed');
  });

  it('MM: the unlocked reserve (4.3) shows and the HALTED chip fires', async () => {
    stubFeed(POD_FEED);
    render(() => (
      <MetaProvider>
        <Quota />
      </MetaProvider>
    ));
    await waitFor(() => expect(screen.getByText('MM')).toBeTruthy());

    const caption =
      document.querySelector('section[data-wallet="MM"] .pq-bar__caption')?.textContent ?? '';
    expect(caption).toContain('10.0% base + 4.3% reserve + 0.0% rollover · allowed 14.9%');
    expect(caption).toContain('governor line');
    expect(caption).not.toContain('= allowed');
    // halt true on the pod copy (and not parked) -> the HALTED chip
    const mm = document.querySelector('section[data-wallet="MM"]')!;
    expect(mm.textContent).not.toContain('PARKED');
    expect(screen.getAllByText('HALTED').length).toBeGreaterThan(0);
  });
});
