import { Repository } from 'typeorm';
import { ProxyFallbackService } from '../proxy-fallback.service';
import { ProviderKeyService } from '../../routing-core/provider-key.service';
import { CustomProvider } from '../../../entities/custom-provider.entity';
import { OpenaiOauthService } from '../../oauth/openai/openai-oauth.service';
import { MinimaxOauthService } from '../../oauth/minimax/minimax-oauth.service';
import { AnthropicOauthService } from '../../oauth/anthropic/anthropic-oauth.service';
import { GeminiOauthService } from '../../oauth/gemini/gemini-oauth.service';
import { KiroOauthService } from '../../oauth/kiro/kiro-oauth.service';
import { XaiOauthService } from '../../oauth/xai/xai-oauth.service';
import { ProviderClient } from '../provider-client';
import { CopilotTokenService } from '../copilot-token.service';
import { ReasoningContentCache } from '../reasoning-content-cache';
import { ModelPricingCacheService } from '../../../model-prices/model-pricing-cache.service';
import { AgentModelParamsService } from '../../routing-core/agent-model-params.service';
import { ProviderParamSpecService } from '../../routing-core/provider-param-spec.service';
import { AutofixService } from '../../autofix/autofix.service';
import { toNativeResponsesRequest } from '../responses-adapter';
import { getProviderParamSpecs, type ProviderParamSpecCatalog } from 'manifest-shared';

// Keep stalled-stream fallback tests fast; only the fallback chain reads it.
jest.mock('../stream-warmup', () => ({
  ...jest.requireActual('../stream-warmup'),
  STREAM_WARMUP_MS: 50,
}));

// glm-5.3: a model whose catalog DECLARES the reasoning-effort knob.
const specCatalog: ProviderParamSpecCatalog = [
  {
    provider: 'z-ai',
    authType: 'api_key',
    model: 'glm-5.3',
    params: [
      {
        path: 'reasoning_effort',
        type: 'enum',
        label: 'Reasoning effort',
        description: 'How hard the model reasons.',
        values: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
        group: 'reasoning',
      },
      {
        path: 'temperature',
        type: 'number',
        label: 'Temperature',
        description: 'Sampling temperature.',
        group: 'sampling',
      },
    ],
  },
  {
    provider: 'openai',
    authType: 'subscription',
    model: 'gpt-6.3-astra',
    params: [
      {
        path: 'reasoning.effort',
        type: 'enum',
        label: 'Reasoning effort',
        description: 'Codex Responses effort.',
        values: ['none', 'low', 'medium', 'high', 'xhigh'],
        group: 'reasoning',
      },
    ],
  },
  {
    provider: 'openai',
    authType: 'subscription',
    model: 'gpt-6-luna',
    params: [
      {
        path: 'reasoning_effort',
        type: 'enum',
        label: 'Reasoning effort',
        description: 'Luna effort.',
        values: ['low', 'medium', 'high', 'xhigh'],
        group: 'reasoning',
      },
    ],
  },
];

const okForward = () => ({
  response: new Response('{}', { status: 200 }),
  isGoogle: false,
  isAnthropic: false,
  isChatGpt: false,
});

describe('ProxyFallbackService reasoning-effort injection', () => {
  let service: ProxyFallbackService;
  let providerClient: jest.Mocked<ProviderClient>;
  let modelParamsService: jest.Mocked<AgentModelParamsService>;
  let providerParamSpecs: jest.Mocked<ProviderParamSpecService>;

  beforeEach(() => {
    const providerKeyService = {
      getProviderApiKey: jest.fn().mockResolvedValue('sk-test-key'),
      getProviderKeyId: jest.fn().mockResolvedValue('up-fallback'),
      getDefaultKeyLabel: jest.fn().mockResolvedValue(undefined),
      getAuthType: jest.fn().mockResolvedValue('api_key'),
      findProviderForModel: jest.fn().mockResolvedValue(undefined),
      getProviderRegion: jest.fn().mockResolvedValue(null),
      hasActiveProvider: jest.fn().mockResolvedValue(true),
      selectProviderKey: jest.fn().mockResolvedValue({
        apiKey: 'sk-test-key',
        id: 'up-fallback',
        region: null,
        label: 'Default',
        priority: 0,
      }),
    } as unknown as jest.Mocked<ProviderKeyService>;

    const customProviderRepo = {
      findOne: jest.fn().mockResolvedValue(null),
    } as unknown as jest.Mocked<Repository<CustomProvider>>;

    const oauth = <T>(): jest.Mocked<T> =>
      ({ unwrapToken: jest.fn().mockResolvedValue(null) }) as unknown as jest.Mocked<T>;

    providerClient = {
      forward: jest.fn(),
    } as unknown as jest.Mocked<ProviderClient>;

    const copilotToken = {
      getCopilotToken: jest.fn().mockResolvedValue('tid=copilot-session-token'),
    } as unknown as jest.Mocked<CopilotTokenService>;

    const pricingCache = {
      getByModel: jest.fn().mockReturnValue(null),
    } as unknown as jest.Mocked<ModelPricingCacheService>;

    modelParamsService = {
      get: jest.fn().mockResolvedValue(null),
      list: jest.fn().mockResolvedValue([]),
      set: jest.fn(),
      delete: jest.fn(),
    } as unknown as jest.Mocked<AgentModelParamsService>;

    providerParamSpecs = {
      getSpecs: jest.fn(async (provider: string, authType: string, model: string) =>
        getProviderParamSpecs(specCatalog, provider, authType as 'api_key' | 'subscription', model),
      ),
      list: jest.fn().mockResolvedValue(specCatalog),
    } as unknown as jest.Mocked<ProviderParamSpecService>;

    const reasoningCache = {
      prepareRequest: jest.fn(
        async (
          requestBody: Record<string, unknown>,
          _sessionKey: string,
          _endpointKey: string | null,
          _model: string,
        ) => requestBody,
      ),
    };

    const autofixService = {
      isRepairable: jest.fn().mockReturnValue(false),
      maybeHeal: jest.fn().mockResolvedValue(null),
    } as unknown as jest.Mocked<AutofixService>;

    service = new ProxyFallbackService(
      providerKeyService,
      customProviderRepo,
      oauth(),
      oauth(),
      oauth(),
      oauth(),
      oauth(),
      oauth(),
      providerClient,
      copilotToken,
      pricingCache,
      modelParamsService,
      providerParamSpecs,
      reasoningCache as unknown as ReasoningContentCache,
      autofixService,
    );
  });

  const forwardedBody = (): Record<string, unknown> =>
    (providerClient.forward.mock.calls[0][0] as { body: Record<string, unknown> }).body;

  const forward = (overrides: Record<string, unknown> = {}) =>
    service.tryForwardToProvider({
      provider: 'z-ai',
      apiKey: 'sk-test-key',
      model: 'glm-5.3',
      body: {
        model: 'glm-5.3',
        messages: [{ role: 'user', content: 'hi' }],
        reasoning_effort: 'high',
      },
      stream: false,
      sessionKey: 'sess-1',
      authType: 'api_key',
      paramMergeContext: { agentId: 'agent-1', scopeKey: 'tier:big' },
      ...overrides,
    });

  it('tier=max reaches upstream even when the client sent high', async () => {
    providerClient.forward.mockResolvedValue(okForward());
    await forward({
      paramMergeContext: {
        agentId: 'agent-1',
        scopeKey: 'tier:big',
        tierReasoningEffort: 'max',
      },
    });
    expect(forwardedBody().reasoning_effort).toBe('max');
  });

  it('hop effort beats the tier effort', async () => {
    providerClient.forward.mockResolvedValue(okForward());
    await forward({
      paramMergeContext: {
        agentId: 'agent-1',
        scopeKey: 'tier:big',
        tierReasoningEffort: 'max',
      },
      hopReasoningEffort: 'xhigh',
    });
    expect(forwardedBody().reasoning_effort).toBe('xhigh');
  });

  it('tier without effort keeps the client value', async () => {
    providerClient.forward.mockResolvedValue(okForward());
    await forward({
      paramMergeContext: {
        agentId: 'agent-1',
        scopeKey: 'tier:big',
        tierReasoningEffort: null,
      },
    });
    expect(forwardedBody().reasoning_effort).toBe('high');
  });

  it('panel value beats the client value when no tier/hop effort is set', async () => {
    providerClient.forward.mockResolvedValue(okForward());
    modelParamsService.get.mockResolvedValue({ reasoning_effort: 'medium' } as never);
    await forward({
      paramMergeContext: {
        agentId: 'agent-1',
        scopeKey: 'tier:big',
        tierReasoningEffort: null,
      },
    });
    expect(forwardedBody().reasoning_effort).toBe('medium');
  });

  it('does not inject or override on a model whose catalog has no reasoning-effort knob', async () => {
    providerClient.forward.mockResolvedValue(okForward());
    await service.tryForwardToProvider({
      provider: 'z-ai',
      apiKey: 'sk-test-key',
      model: 'gpt-4o',
      body: {
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'hi' }],
        reasoning_effort: 'high',
      },
      stream: false,
      sessionKey: 'sess-1',
      authType: 'api_key',
      paramMergeContext: {
        agentId: 'agent-1',
        scopeKey: 'tier:big',
        tierReasoningEffort: 'max',
      },
    });
    // No injection (catalog has no knob); the client-sent value passes
    // through untouched — provider wire translation owns stripping it.
    expect(forwardedBody().reasoning_effort).toBe('high');
  });

  it('overrides inbound Responses reasoning.effort=medium when hopReasoningEffort=xhigh on gpt-6.3-astra (P0-1)', async () => {
    providerClient.forward.mockResolvedValue(okForward());
    await service.tryForwardToProvider({
      provider: 'openai',
      apiKey: 'oauth-token',
      model: 'gpt-6.3-astra',
      body: {
        model: 'gpt-6.3-astra-xhigh',
        input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
        reasoning: { effort: 'medium' },
      },
      stream: true,
      sessionKey: 'sess-astra',
      authType: 'subscription',
      apiMode: 'responses',
      hopReasoningEffort: 'xhigh',
      paramMergeContext: {
        agentId: 'agent-1',
        scopeKey: 'tier:default',
        tierReasoningEffort: 'xhigh',
      },
    });
    const call = providerClient.forward.mock.calls[0][0];
    expect(call.savedRequestParams?.reasoning_effort).toBe('xhigh');
    const wire = toNativeResponsesRequest(call.body, 'gpt-6.3-astra', {
      mapReasoningSummary: true,
      savedRequestParams: call.savedRequestParams,
    });
    expect(wire.reasoning).toEqual({ summary: 'auto', effort: 'xhigh' });
    expect(wire).not.toHaveProperty('reasoning_effort');
  });

  it('clamps client-sent reasoning.effort=none to low on mandatory-reasoning gpt-6.3-astra via real ProviderParamSpecService', async () => {
    const realSpecService = new ProviderParamSpecService();
    providerParamSpecs.getSpecs.mockImplementation((prov, auth, mod) =>
      realSpecService.getSpecs(prov, auth, mod),
    );
    providerClient.forward.mockResolvedValue(okForward());
    await service.tryForwardToProvider({
      provider: 'openai',
      apiKey: 'oauth-token',
      model: 'gpt-6.3-astra',
      body: {
        model: 'gpt-6.3-astra',
        input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
        reasoning: { effort: 'none' },
      },
      stream: true,
      sessionKey: 'sess-astra-none',
      authType: 'subscription',
      apiMode: 'responses',
      paramMergeContext: {
        agentId: 'agent-1',
        scopeKey: 'tier:default',
      },
    });
    const call = providerClient.forward.mock.calls[0][0];
    expect(call.savedRequestParams?.reasoning_effort).toBe('low');
    const wire = toNativeResponsesRequest(call.body, 'gpt-6.3-astra', {
      stripCodexUnsupported: true,
      mapReasoningSummary: true,
      savedRequestParams: call.savedRequestParams,
    });
    expect(wire.reasoning).toEqual({ summary: 'auto', effort: 'low' });
  });

  it('strips foreign reasoning items on cross-model Responses fallback and skips compaction-sealed cross-model hops (P1-1)', async () => {
    providerClient.forward.mockResolvedValue(okForward());
    const uncompactedRes = await service.tryFallbacks(
      'agent-1',
      'tenant-1',
      ['gpt-6-luna'],
      {
        model: 'gpt-6.3-astra',
        input: [
          { role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
          { type: 'reasoning', id: 'rs_1', encrypted_content: 'gAAAA_astra_only' },
        ],
      },
      true,
      'sess-fallback',
      'gpt-6.3-astra',
      undefined,
      'openai',
      'subscription',
      undefined,
      undefined,
      'responses',
      undefined,
      [
        {
          provider: 'openai',
          authType: 'subscription',
          model: 'gpt-6-luna',
          reasoning_effort: 'max',
        },
      ],
      { agentId: 'agent-1', scopeKey: 'tier:default', tierReasoningEffort: 'max' },
    );
    expect(uncompactedRes.success?.model).toBe('gpt-6-luna');
    const fallbackCall = providerClient.forward.mock.calls[0][0];
    expect(fallbackCall.body.input).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
    ]);
    // Also clamps 'max' down to Luna's supported 'xhigh' ceiling.
    expect(fallbackCall.savedRequestParams?.reasoning_effort).toBe('xhigh');

    providerClient.forward.mockClear();
    const compactedRes = await service.tryFallbacks(
      'agent-1',
      'tenant-1',
      ['gpt-6-luna'],
      {
        model: 'gpt-6.3-astra',
        input: [
          { type: 'compaction', id: 'cmp_1', encrypted_content: 'gAAAA_astra_checkpoint' },
          { role: 'user', content: [{ type: 'input_text', text: 'after checkpoint' }] },
        ],
      },
      true,
      'sess-compacted',
      'gpt-6.3-astra',
      undefined,
      'openai',
      'subscription',
      undefined,
      undefined,
      'responses',
      undefined,
      [{ provider: 'openai', authType: 'subscription', model: 'gpt-6-luna' }],
      { agentId: 'agent-1', scopeKey: 'tier:default' },
    );
    expect(compactedRes.success).toBeNull();
    expect(providerClient.forward).not.toHaveBeenCalled();
  });
});
