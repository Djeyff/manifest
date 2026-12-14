import {
  CACHE_MARKER_ALLOWLIST_ENV,
  CACHE_MARKER_HONOURING_ENDPOINT_KEYS,
  cacheMarkerAllowlist,
  countCacheControlMarkers,
  shouldStripCacheMarkers,
  stripCacheControlMarkers,
} from './cache-marker-policy';

const EPHEMERAL = { type: 'ephemeral' };

describe('shouldStripCacheMarkers', () => {
  it('never strips for the endpoint keys whose upstream honours markers', () => {
    for (const key of CACHE_MARKER_HONOURING_ENDPOINT_KEYS) {
      expect(shouldStripCacheMarkers(key)).toBe(false);
    }
    expect(shouldStripCacheMarkers('qwen-subscription')).toBe(false);
    expect(shouldStripCacheMarkers('QWEN')).toBe(false);
  });

  it('strips for every other OpenAI-compatible upstream', () => {
    for (const key of ['minimax', 'zai', 'deepseek', 'custom', 'openai']) {
      expect(shouldStripCacheMarkers(key)).toBe(true);
    }
  });

  it('honours the operator allowlist and flips one provider back', () => {
    expect(shouldStripCacheMarkers('minimax', new Set(['minimax']))).toBe(false);
    expect(shouldStripCacheMarkers('zai', new Set(['minimax']))).toBe(true);
  });

  it('reads the allowlist from the environment', () => {
    const env = { [CACHE_MARKER_ALLOWLIST_ENV]: ' MiniMax , zai ,' } as NodeJS.ProcessEnv;
    expect(cacheMarkerAllowlist(env)).toEqual(new Set(['minimax', 'zai']));
    expect(shouldStripCacheMarkers('minimax', cacheMarkerAllowlist(env))).toBe(false);
  });
});

describe('stripCacheControlMarkers', () => {
  const body = {
    messages: [
      {
        role: 'system',
        content: [{ type: 'text', text: 'sys', cache_control: EPHEMERAL }],
      },
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 't', arguments: '{}' },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'call-1',
        content: [{ type: 'text', text: 'result', cache_control: EPHEMERAL }],
      },
    ],
    tools: [
      { type: 'function', function: { name: 't', parameters: {} }, cache_control: EPHEMERAL },
    ],
    temperature: 0.7,
  };

  it('removes every marker from message parts and from the tools array', () => {
    const stripped = stripCacheControlMarkers(body);
    const messages = stripped.messages as Array<Record<string, any>>;
    expect(countCacheControlMarkers(stripped)).toBe(0);
    expect(messages[0].content).toEqual([{ type: 'text', text: 'sys' }]);
    expect(messages[3].content).toEqual([{ type: 'text', text: 'result' }]);
    expect(stripped.tools).toEqual([{ type: 'function', function: { name: 't', parameters: {} } }]);
  });

  it('leaves everything else byte-identical', () => {
    const stripped = stripCacheControlMarkers(body);
    const messages = stripped.messages as Array<Record<string, any>>;
    expect(messages[1]).toEqual({ role: 'user', content: 'hi' });
    expect(messages[2]).toEqual(body.messages[2]);
    expect(stripped.temperature).toBe(0.7);
  });

  it('does not mutate the body it was given', () => {
    const snapshot = structuredClone(body);
    stripCacheControlMarkers(body);
    expect(body).toEqual(snapshot);
    expect(countCacheControlMarkers(body)).toBe(3);
  });

  it('is a no-op for a body without markers', () => {
    const plain = { messages: [{ role: 'user', content: 'hi' }] };
    expect(stripCacheControlMarkers(plain)).toEqual(plain);
  });

  it('strips markers from native Responses input items and top-level cache_control', () => {
    const responsesBody = {
      cache_control: EPHEMERAL,
      input: [
        {
          type: 'message',
          role: 'user',
          cache_control: EPHEMERAL,
          content: [{ type: 'input_text', text: 'hello', cache_control: EPHEMERAL }],
        },
      ],
      tools: [{ type: 'function', name: 'lookup', cache_control: EPHEMERAL }],
    };
    const stripped = stripCacheControlMarkers(responsesBody);
    expect(countCacheControlMarkers(stripped)).toBe(0);
    expect(stripped.cache_control).toBeUndefined();
    expect(stripped.input).toEqual([
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'hello' }],
      },
    ]);
    expect(stripped.tools).toEqual([{ type: 'function', name: 'lookup' }]);
  });
});

describe('countCacheControlMarkers', () => {
  it('counts markers in messages and tools', () => {
    expect(
      countCacheControlMarkers({
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'a', cache_control: EPHEMERAL }] },
        ],
        tools: [{ type: 'function', function: {}, cache_control: EPHEMERAL }],
      }),
    ).toBe(2);
  });

  it('counts zero for a body without markers', () => {
    expect(countCacheControlMarkers({ messages: [{ role: 'user', content: 'hi' }] })).toBe(0);
  });
});
