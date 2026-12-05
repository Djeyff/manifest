import { ProviderClient } from '../provider-client';
import { CACHE_MARKER_ALLOWLIST_ENV, countCacheControlMarkers } from '../cache-marker-policy';

const mockFetch = jest.fn();
(globalThis as unknown as { fetch: typeof fetch }).fetch = mockFetch;

const EPHEMERAL = { type: 'ephemeral' };

/**
 * The recorded marker shape: a tool result whose content is a text block
 * carrying `cache_control`, plus a tools array with a marker on the last
 * definition (the shape Hermes sends to the gateway).
 */
function markedBody() {
  return {
    messages: [
      {
        role: 'system',
        content: [{ type: 'text', text: 'system block', cache_control: EPHEMERAL }],
      },
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{}' } },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'call-1',
        content: [{ type: 'text', text: 'tool result', cache_control: EPHEMERAL }],
      },
    ],
    tools: [
      {
        type: 'function',
        function: { name: 'lookup', parameters: { type: 'object', properties: {} } },
        cache_control: EPHEMERAL,
      },
    ],
  };
}

function wireBody(): Record<string, any> {
  const init = mockFetch.mock.calls[0][1] as RequestInit;
  return JSON.parse(init.body as string);
}

describe('cache-marker policy on the OpenAI-compatible leg', () => {
  const previousMode = process.env.MANIFEST_MODE;
  const previousAllowlist = process.env[CACHE_MARKER_ALLOWLIST_ENV];
  const client = new ProviderClient();

  beforeEach(() => {
    process.env.MANIFEST_MODE = 'selfhosted';
    delete process.env[CACHE_MARKER_ALLOWLIST_ENV];
    mockFetch.mockReset();
    mockFetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'chat-test',
          object: 'chat.completion',
          model: 'test',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200 },
      ),
    );
  });

  afterAll(() => {
    if (previousMode === undefined) delete process.env.MANIFEST_MODE;
    else process.env.MANIFEST_MODE = previousMode;
    if (previousAllowlist === undefined) delete process.env[CACHE_MARKER_ALLOWLIST_ENV];
    else process.env[CACHE_MARKER_ALLOWLIST_ENV] = previousAllowlist;
  });

  it('forwards client cache_control markers to Alibaba untouched', async () => {
    const body = markedBody();
    const result = await client.forward({
      provider: 'qwen',
      apiKey: 'sk-test',
      model: 'qwen3-max',
      body,
      stream: false,
    });
    expect(result.response.ok).toBe(true);
    const sent = wireBody();
    // The client's own markers survive byte-for-byte.
    expect(sent.messages[0].content).toEqual(body.messages[0].content);
    expect(sent.messages[3].content).toEqual(body.messages[3].content);
    expect(sent.tools).toEqual(body.tools);
    // Plus the gateway's own marker on the last user message.
    expect(countCacheControlMarkers(sent)).toBe(4);
  });

  it('keeps client cache_control markers on OpenRouter (it honours the shape)', async () => {
    const body = markedBody();
    const result = await client.forward({
      provider: 'openrouter',
      apiKey: 'sk-test',
      model: 'anthropic/claude-sonnet-4',
      body,
      stream: false,
    });
    expect(result.response.ok).toBe(true);
    const sent = wireBody();
    expect(sent.messages[3].content).toEqual(body.messages[3].content);
    expect(sent.tools).toEqual(body.tools);
  });

  it.each([
    ['minimax', 'MiniMax-M3.1-Flash'],
    ['deepseek', 'deepseek-chat'],
    ['zai', 'glm-4.6'],
  ])('strips every cache_control marker before forwarding to %s', async (provider, model) => {
    const body = markedBody();
    const result = await client.forward({
      provider,
      apiKey: 'sk-test',
      model,
      body,
      stream: false,
    });
    expect(result.response.ok).toBe(true);
    const sent = wireBody();
    expect(countCacheControlMarkers(sent)).toBe(0);
    // Nothing else changed.
    expect(sent.messages[3].content).toEqual([{ type: 'text', text: 'tool result' }]);
    expect(sent.tools).toEqual([
      {
        type: 'function',
        function: { name: 'lookup', parameters: { type: 'object', properties: {} } },
      },
    ]);
  });

  it('does not mutate the caller body while stripping', async () => {
    const body = markedBody();
    const snapshot = structuredClone(body);
    await client.forward({
      provider: 'minimax',
      apiKey: 'sk-test',
      model: 'MiniMax-M3.1-Flash',
      body,
      stream: false,
    });
    expect(body).toEqual(snapshot);
  });

  it('flips one provider back through the allowlist', async () => {
    process.env[CACHE_MARKER_ALLOWLIST_ENV] = 'minimax';
    const body = markedBody();
    await client.forward({
      provider: 'minimax',
      apiKey: 'sk-test',
      model: 'MiniMax-M3.1-Flash',
      body,
      stream: false,
    });
    const sent = wireBody();
    expect(countCacheControlMarkers(sent)).toBe(3);
    expect(sent.messages[3].content).toEqual(body.messages[3].content);
  });
});
