import {
  callerIsAllowlisted,
  dayWindowStart,
  evaluateWalletBudget,
  inNightWindow,
  isOwnerAnswerTrigger,
  orderCandidates,
  parseWalletBudget,
  preferredWalletHeaderValue,
  promotePreferredRouteHop,
  promotePreferredWallet,
  resolveWalletBudgetMode,
  triggerHeaderValue,
  walletBudgetMessage,
  weekWindowStart,
  WALLET_NIGHT_WINDOW_DEFAULT,
  type WalletBudgetConfig,
  type WalletGateCallerContext,
} from './wallet-budget';

const NIGHT = { start: '00:30', end: '06:05', offset_minutes: -240 };
/** 06:00Z = 02:00 SDQ — inside the default night window. */
const INSIDE = new Date('2026-11-19T06:00:00.000Z');
/** 14:00Z = 10:00 SDQ — daytime. */
const DAY = new Date('2026-11-19T14:00:00.000Z');

describe('parseWalletBudget', () => {
  it('treats absent/null/empty as ungoverned', () => {
    expect(parseWalletBudget(null).config).toBeNull();
    expect(parseWalletBudget(undefined).config).toBeNull();
    expect(parseWalletBudget('   ').config).toBeNull();
    expect(parseWalletBudget({}).config).toBeNull();
  });

  it('parses a JSON string column value', () => {
    const raw = JSON.stringify({
      daily_usd: 12,
      weekly_usd: 60,
      week_anchor_utc: '04:30',
      night_window: NIGHT,
      allow: ['KaanAssistV2', 'owner-answer'],
    });
    const parsed = parseWalletBudget(raw);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.config).toEqual({
      daily_usd: 12,
      weekly_usd: 60,
      week_anchor_utc: '04:30',
      night_window: NIGHT,
      allow: ['KaanAssistV2', 'owner-answer'],
    });
  });

  it('passes objects straight through', () => {
    expect(parseWalletBudget({ daily_usd: 5 }).config).toEqual({ daily_usd: 5 });
  });

  it('drops malformed pieces with warnings instead of crashing routing', () => {
    const parsed = parseWalletBudget({
      daily_usd: 'twelve',
      weekly_usd: -3,
      week_anchor_utc: '25:99',
      night_window: { start: 'nope', end: '06:05' },
      allow: 'KaanAssistV2',
    });
    // Nothing usable remained → the wallet is ungoverned, never half-governed.
    expect(parsed.config).toBeNull();
    expect(parsed.warnings).toHaveLength(5);
  });

  it('keeps a valid window and defaults its offset to SDQ', () => {
    const parsed = parseWalletBudget({ night_window: { start: '00:30', end: '06:05' } });
    expect(parsed.config?.night_window).toEqual({ start: '00:30', end: '06:05' });
  });

  it('reports invalid JSON as ungoverned, never blocking traffic', () => {
    const parsed = parseWalletBudget('{oops');
    expect(parsed.config).toBeNull();
    expect(parsed.warnings).toEqual(['budget is not valid JSON — wallet ungoverned']);
  });

  it('drops non-string allow entries', () => {
    const parsed = parseWalletBudget({ allow: ['KaanAssistV2', 7, 'owner-answer'] });
    expect(parsed.config?.allow).toEqual(['KaanAssistV2', 'owner-answer']);
    expect(parsed.warnings).toHaveLength(1);
  });
});

describe('resolveWalletBudgetMode', () => {
  it('maps the three postures and falls back to off', () => {
    expect(resolveWalletBudgetMode('shadow')).toBe('shadow');
    expect(resolveWalletBudgetMode(' ENFORCE ')).toBe('enforce');
    expect(resolveWalletBudgetMode('off')).toBe('off');
    expect(resolveWalletBudgetMode(undefined)).toBe('off');
    expect(resolveWalletBudgetMode('shaddow')).toBe('off');
  });
});

describe('inNightWindow', () => {
  it('matches SDQ clock time through the fixed offset', () => {
    expect(inNightWindow(INSIDE, NIGHT)).toBe(true);
    expect(inNightWindow(DAY, NIGHT)).toBe(false);
    expect(inNightWindow(INSIDE, WALLET_NIGHT_WINDOW_DEFAULT)).toBe(true);
  });

  it('supports windows that cross midnight', () => {
    const window = { start: '22:00', end: '06:05', offset_minutes: -240 };
    // 03:30Z = 23:30 SDQ — after the 22:00 start, before the 06:05 end.
    expect(inNightWindow(new Date('2026-11-19T03:30:00.000Z'), window)).toBe(true);
    expect(inNightWindow(DAY, window)).toBe(false);
  });

  it('is never "inside" when start equals end', () => {
    expect(inNightWindow(INSIDE, { start: '00:30', end: '00:30' })).toBe(false);
  });
});

describe('dayWindowStart / weekWindowStart', () => {
  it('opens the day window at SDQ midnight', () => {
    expect(dayWindowStart(INSIDE).toISOString()).toBe('2026-11-19T04:00:00.000Z');
    expect(dayWindowStart(new Date('2026-11-19T03:59:59.000Z')).toISOString()).toBe(
      '2026-11-18T04:00:00.000Z',
    );
  });

  it('anchors the week on Monday at the configured UTC time', () => {
    // 2026-11-19 is a Thursday → week opened Monday 2026-11-16.
    expect(weekWindowStart(INSIDE, '00:00').toISOString()).toBe('2026-11-16T00:00:00.000Z');
    expect(weekWindowStart(INSIDE, '04:30').toISOString()).toBe('2026-11-16T04:30:00.000Z');
    // Monday 01:00Z with a 02:30 anchor is still the PREVIOUS Monday's week.
    expect(weekWindowStart(new Date('2026-11-16T01:00:00.000Z'), '02:30').toISOString()).toBe(
      '2026-11-09T02:30:00.000Z',
    );
  });
});

describe('owner-answer trigger', () => {
  it('matches only owner- prefixed trigger headers', () => {
    expect(isOwnerAnswerTrigger('owner-1572776073345634304')).toBe(true);
    expect(isOwnerAnswerTrigger('OWNER-9')).toBe(true);
    expect(isOwnerAnswerTrigger(' schedule-sweep ')).toBe(false);
    expect(isOwnerAnswerTrigger('')).toBe(false);
    expect(isOwnerAnswerTrigger(null)).toBe(false);
    expect(isOwnerAnswerTrigger(undefined)).toBe(false);
  });

  it('reads the trigger header case-insensitively off the request headers', () => {
    expect(triggerHeaderValue({ 'x-manifest-trigger': 'owner-42' })).toBe('owner-42');
    expect(triggerHeaderValue({ 'X-Manifest-Trigger': 'owner-42' })).toBe('owner-42');
    expect(triggerHeaderValue({ 'x-manifest-trigger': '  owner-42 ' })).toBe('owner-42');
    expect(triggerHeaderValue({ 'other-header': 'owner-42' })).toBeNull();
    expect(triggerHeaderValue(undefined)).toBeNull();
    expect(triggerHeaderValue({ 'x-manifest-trigger': ['a', 'b'] })).toBeNull();
  });
});

describe('callerIsAllowlisted', () => {
  const allow = ['KaanAssistV2', 'owner-answer'];

  it('matches tier names case-insensitively', () => {
    expect(callerIsAllowlisted(allow, { tierName: 'kaanassistv2' })).toBe(true);
  });

  it('matches agent names', () => {
    expect(callerIsAllowlisted(allow, { agentName: 'KaanAssistV2' })).toBe(true);
  });

  it('admits the owner-answer pseudo-entry only with an owner trigger header', () => {
    expect(callerIsAllowlisted(allow, { agentName: 'architect', triggerHeader: 'owner-157' })).toBe(
      true,
    );
    expect(callerIsAllowlisted(allow, { agentName: 'architect' })).toBe(false);
    expect(
      callerIsAllowlisted(allow, { agentName: 'architect', triggerHeader: 'cron-digest' }),
    ).toBe(false);
  });

  it('never matches unknown callers', () => {
    expect(callerIsAllowlisted(allow, {})).toBe(false);
    expect(callerIsAllowlisted([], { tierName: 'KaanAssistV2' })).toBe(false);
    expect(callerIsAllowlisted(null, { tierName: 'KaanAssistV2' })).toBe(false);
  });
});

describe('evaluateWalletBudget', () => {
  const config: WalletBudgetConfig = {
    daily_usd: 12,
    weekly_usd: 60,
    night_window: NIGHT,
    allow: ['KaanAssistV2', 'owner-answer'],
  };

  it('rejects on the daily cap with a spend-vs-line receipt', () => {
    const decision = evaluateWalletBudget(
      config,
      { day_usd: 12, week_usd: 20 },
      { agentName: 'architect' },
      DAY,
    );
    expect(decision).toEqual({
      allowed: false,
      rule: 'daily_cap',
      detail: 'day spend 12.00 USD >= daily line 12.00 USD',
    });
  });

  it('falls through to the weekly cap when the day is under', () => {
    const decision = evaluateWalletBudget(
      config,
      { day_usd: 3, week_usd: 60 },
      { agentName: 'architect' },
      DAY,
    );
    expect(decision).toEqual({
      allowed: false,
      rule: 'weekly_cap',
      detail: 'week spend 60.00 USD >= weekly line 60.00 USD',
    });
  });

  it('rejects non-allowlisted callers inside the night window', () => {
    const decision = evaluateWalletBudget(
      config,
      { day_usd: 1, week_usd: 2 },
      { agentName: 'autonomous-sweeper' },
      INSIDE,
    );
    expect(decision).toEqual({
      allowed: false,
      rule: 'night_window',
      detail: 'inside night window 00:30-06:05 (SDQ) and caller is not allowlisted',
    });
  });

  it('admits allowlisted and owner-answer callers inside the night window', () => {
    expect(
      evaluateWalletBudget(
        config,
        { day_usd: 1, week_usd: 2 },
        { tierName: 'KaanAssistV2' },
        INSIDE,
      ).allowed,
    ).toBe(true);
    expect(
      evaluateWalletBudget(
        config,
        { day_usd: 1, week_usd: 2 },
        { agentName: 'architect', triggerHeader: 'owner-1' },
        INSIDE,
      ).allowed,
    ).toBe(true);
  });

  it('never lets the allowlist bypass a hard cap', () => {
    const decision = evaluateWalletBudget(
      config,
      { day_usd: 99, week_usd: 20 },
      { tierName: 'KaanAssistV2' },
      INSIDE,
    );
    expect(decision).toEqual({ allowed: false, rule: 'daily_cap', detail: expect.any(String) });
  });

  it('admits under-line spend outside the window', () => {
    expect(
      evaluateWalletBudget(
        config,
        { day_usd: 11.99, week_usd: 20 },
        { agentName: 'architect' },
        DAY,
      ).allowed,
    ).toBe(true);
  });
});

describe('orderCandidates', () => {
  const keys = [
    { label: 'main', id: 'w1' },
    { label: 'reserve', id: 'w2' },
    { label: 'zai-3', id: 'w3' },
  ];

  it('moves the pinned wallet to the front, preserving the rest of the chain', () => {
    expect(orderCandidates(keys, 'reserve')).toEqual([
      { label: 'reserve', id: 'w2' },
      { label: 'main', id: 'w1' },
      { label: 'zai-3', id: 'w3' },
    ]);
    expect(orderCandidates(keys, 'MAIN')).toEqual([
      { label: 'main', id: 'w1' },
      { label: 'reserve', id: 'w2' },
      { label: 'zai-3', id: 'w3' },
    ]);
  });

  it('returns the chain untouched without a pin or with an unknown pin', () => {
    expect(orderCandidates(keys, null)).toEqual(keys);
    expect(orderCandidates(keys, 'ghost')).toEqual(keys);
  });

  it('promotes preferredWallet when no hard pin is requested, and never overrides a hard pin', () => {
    expect(orderCandidates(keys, null, ' zai-3 ')).toEqual([
      { label: 'zai-3', id: 'w3' },
      { label: 'main', id: 'w1' },
      { label: 'reserve', id: 'w2' },
    ]);
    // Hard pin wins over soft preferredWallet
    expect(orderCandidates(keys, 'reserve', 'zai-3')).toEqual([
      { label: 'reserve', id: 'w2' },
      { label: 'main', id: 'w1' },
      { label: 'zai-3', id: 'w3' },
    ]);
    // Explicit hard pin (even if absent) blocks soft preferredWallet promotion
    expect(orderCandidates(keys, 'ghost', 'zai-3')).toEqual(keys);
  });
});

describe('promotePreferredWallet & preferredWalletHeaderValue', () => {
  it('reads x-manifest-preferred-wallet case-insensitively and trims whitespace', () => {
    expect(preferredWalletHeaderValue({ 'x-manifest-preferred-wallet': '  zai-2 ' })).toBe('zai-2');
    expect(preferredWalletHeaderValue({ 'X-Manifest-Preferred-Wallet': 'main' })).toBe('main');
    expect(preferredWalletHeaderValue({ 'x-manifest-preferred-wallet': '   ' })).toBeNull();
    expect(preferredWalletHeaderValue({ 'x-manifest-preferred-wallet': ['a', 'b'] })).toBeNull();
    expect(preferredWalletHeaderValue(undefined)).toBeNull();
  });

  it('matches label first, or provider if label does not match, skipping inactive/paused', () => {
    const candidates = [
      { label: 'primary', provider: 'openai', is_active: true },
      { label: 'secondary', provider: 'zai', is_active: true },
      { label: 'paused-zai', provider: 'zai', is_active: true, paused: true },
      { label: 'inactive-zai', provider: 'zai', is_active: false },
    ];

    // Exact label match
    expect(promotePreferredWallet(candidates, 'SECONDARY').map((c) => c.label)).toEqual([
      'secondary',
      'primary',
      'paused-zai',
      'inactive-zai',
    ]);

    // Provider fallback when label does not match
    expect(promotePreferredWallet(candidates, 'zai').map((c) => c.label)).toEqual([
      'secondary',
      'primary',
      'paused-zai',
      'inactive-zai',
    ]);

    // Paused / inactive preferred wallet is not promoted
    expect(promotePreferredWallet(candidates, 'paused-zai')).toEqual(candidates);
    expect(promotePreferredWallet(candidates, 'inactive-zai')).toEqual(candidates);
    expect(promotePreferredWallet(candidates, 'nonexistent')).toEqual(candidates);
  });
});

describe('promotePreferredRouteHop (cross-provider header-tier hop promotion)', () => {
  const mmHop = { provider: 'minimax', model: 'MiniMax-M3.1-Flash', keyLabel: 'RCR MM' };
  const aliHop = { provider: 'alibaba', model: 'qwen3.8-flash', keyLabel: 'Alibaba' };
  const zaiMainHop = { provider: 'zai', model: 'glm-4.7', keyLabel: 'RCR' };
  const zaiBackupHop = { provider: 'zai', model: 'glm-4.7', keyLabel: 'RCR Backup' };

  it('returns original chain with promoted=false when preferredWallet is absent or empty', () => {
    expect(promotePreferredRouteHop(mmHop, [aliHop, zaiMainHop], undefined)).toEqual({
      ordered: [mmHop, aliHop, zaiMainHop],
      promoted: false,
    });
    expect(promotePreferredRouteHop(mmHop, null, '   ')).toEqual({
      ordered: [mmHop],
      promoted: false,
    });
  });

  it('promotes exact keyLabel match ahead of provider/alias matches', () => {
    const ccrMm = { provider: 'minimax', model: 'MiniMax-M3.1-Flash', keyLabel: 'CCR MM' };
    const result = promotePreferredRouteHop(mmHop, [aliHop, ccrMm], ' ccr mm ');
    expect(result).toEqual({
      ordered: [ccrMm, mmHop, aliHop],
      promoted: true,
    });
  });

  it('promotes exact provider match and preserves relative order of remaining hops', () => {
    const result = promotePreferredRouteHop(mmHop, [zaiMainHop, aliHop], 'alibaba');
    expect(result).toEqual({
      ordered: [aliHop, mmHop, zaiMainHop],
      promoted: true,
    });
  });

  it('promotes deterministic wallet-family alias matches (alibaba/qwen, minimax/mm, zai-max/zai-pro)', () => {
    const dashscopeHop = {
      provider: 'alibaba-coding-plan',
      model: 'qwen3.8-flash',
      keyLabel: 'Qwen Plan',
    };
    expect(promotePreferredRouteHop(mmHop, [dashscopeHop, zaiMainHop], 'alibaba')).toEqual({
      ordered: [dashscopeHop, mmHop, zaiMainHop],
      promoted: true,
    });

    const mmByLabel = { provider: 'custom-mm', model: 'm3', keyLabel: 'RCR MM' };
    expect(promotePreferredRouteHop(aliHop, [mmByLabel], 'minimax')).toEqual({
      ordered: [mmByLabel, aliHop],
      promoted: true,
    });

    expect(promotePreferredRouteHop(mmHop, [zaiMainHop, zaiBackupHop], 'zai-max')).toEqual({
      ordered: [zaiMainHop, mmHop, zaiBackupHop],
      promoted: true,
    });

    expect(promotePreferredRouteHop(zaiMainHop, [zaiBackupHop], 'zai-pro')).toEqual({
      ordered: [zaiBackupHop, zaiMainHop],
      promoted: true,
    });

    const openaiHop = { provider: 'openai', model: 'gpt-5.4', keyLabel: 'Default' };
    expect(promotePreferredRouteHop(zaiMainHop, [openaiHop], 'openai')).toEqual({
      ordered: [openaiHop, zaiMainHop],
      promoted: true,
    });
    expect(promotePreferredRouteHop(zaiMainHop, [openaiHop], 'codex')).toEqual({
      ordered: [openaiHop, zaiMainHop],
      promoted: true,
    });
  });

  it('promotes OpenAI-family hops for an openai/chatgpt/codex preference (RET-1243 S2 regression)', () => {
    const openaiHop = { provider: 'openai', model: 'gpt-5.1-codex', keyLabel: 'Default' };
    const chatgptHop = { provider: 'chatgpt', model: 'gpt-5.1', keyLabel: 'Default' };
    const codexHop = { provider: 'codex', model: 'gpt-5.1-codex', keyLabel: 'Default' };

    expect(promotePreferredRouteHop(mmHop, [openaiHop, aliHop], 'openai')).toEqual({
      ordered: [openaiHop, mmHop, aliHop],
      promoted: true,
    });

    // Family alias: a chatgpt/codex provider is OpenAI-family too.
    expect(promotePreferredRouteHop(mmHop, [chatgptHop, zaiMainHop], 'openai')).toEqual({
      ordered: [chatgptHop, mmHop, zaiMainHop],
      promoted: true,
    });

    expect(promotePreferredRouteHop(mmHop, [codexHop, zaiMainHop], 'openai')).toEqual({
      ordered: [codexHop, mmHop, zaiMainHop],
      promoted: true,
    });

    // The aliases resolve to the same family in either direction.
    expect(promotePreferredRouteHop(mmHop, [openaiHop, zaiMainHop], 'chatgpt')).toEqual({
      ordered: [openaiHop, mmHop, zaiMainHop],
      promoted: true,
    });

    expect(promotePreferredRouteHop(mmHop, [openaiHop, zaiMainHop], 'codex')).toEqual({
      ordered: [openaiHop, mmHop, zaiMainHop],
      promoted: true,
    });
  });

  it('never promotes an OpenAI hop for a non-OpenAI preference (RET-1243 S2 regression)', () => {
    const openaiHop = { provider: 'openai', model: 'gpt-5.1-codex', keyLabel: 'Default' };
    expect(promotePreferredRouteHop(mmHop, [openaiHop, zaiMainHop], 'minimax')).toEqual({
      ordered: [mmHop, openaiHop, zaiMainHop],
      promoted: false,
    });
    // `zai-max` promotes the Z.AI hop, never the OpenAI one.
    const zaiResult = promotePreferredRouteHop(mmHop, [openaiHop, zaiMainHop], 'zai-max');
    expect(zaiResult.promoted).toBe(true);
    expect(zaiResult.ordered[0]).toEqual(zaiMainHop);
    expect(zaiResult.ordered.indexOf(openaiHop)).toBe(2);
  });

  it('returns promoted=false when primary already matches or when preferred provider is not in the tier chain', () => {
    expect(promotePreferredRouteHop(mmHop, [aliHop], 'minimax')).toEqual({
      ordered: [mmHop, aliHop],
      promoted: false,
    });

    // Judgment tier with GLM only must NEVER synthesize or switch to Alibaba
    expect(promotePreferredRouteHop(zaiMainHop, [zaiBackupHop], 'alibaba')).toEqual({
      ordered: [zaiMainHop, zaiBackupHop],
      promoted: false,
    });
  });
});

describe('walletBudgetMessage', () => {
  const config: WalletBudgetConfig = {
    daily_usd: 12,
    weekly_usd: 60,
    night_window: NIGHT,
    allow: [],
  };

  it('names the wallet, rule, and spend vs line for the caps', () => {
    expect(
      walletBudgetMessage('main', { allowed: false, rule: 'daily_cap', detail: 'x' }, config, {
        day_usd: 12,
        week_usd: 20,
      }),
    ).toEqual({
      metric: 'main wallet daily cap',
      used: '12.00 USD',
      threshold: '12.00 USD',
      period: 'today (SDQ)',
    });
    expect(
      walletBudgetMessage('main', { allowed: false, rule: 'weekly_cap', detail: 'x' }, config, {
        day_usd: 1,
        week_usd: 60,
      }),
    ).toEqual({
      metric: 'main wallet weekly cap',
      used: '60.00 USD',
      threshold: '60.00 USD',
      period: 'this week',
    });
  });

  it('names the window for night-window blocks', () => {
    expect(
      walletBudgetMessage('main', { allowed: false, rule: 'night_window', detail: 'x' }, config, {
        day_usd: 1,
        week_usd: 2,
      }),
    ).toEqual({
      metric: 'main wallet night window',
      used: 'blocked',
      threshold: '00:30-06:05 SDQ',
      period: 'night; allowlisted callers and owner answers only',
    });
  });
});

describe('WalletGateCallerContext typing smoke', () => {
  it('accepts the shapes the proxy builds', () => {
    const caller: WalletGateCallerContext = {
      agentName: 'architect',
      tierName: 'Architect',
      triggerHeader: 'owner-1',
    };
    expect(callerIsAllowlisted(['architect'], caller)).toBe(true);
  });
});
