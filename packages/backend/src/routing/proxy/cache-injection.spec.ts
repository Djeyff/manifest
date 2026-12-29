import {
  applyQwenCacheControlFallback,
  injectOpenAiMessageCacheControl,
  injectOpenRouterCacheControl,
} from './cache-injection';
import { countCacheControlMarkers } from './cache-marker-policy';

const EPHEMERAL = { type: 'ephemeral' } as const;

describe('injectOpenRouterCacheControl', () => {
  it('is a no-op when the body has no messages array', () => {
    const body: Record<string, unknown> = {};
    injectOpenRouterCacheControl(body);
    expect(body).toEqual({});
  });

  it('converts a string system message into a text block with cache_control', () => {
    const body = {
      messages: [
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: 'hi' },
      ],
    };
    injectOpenRouterCacheControl(body);
    expect(body.messages[0]).toEqual({
      role: 'system',
      content: [
        {
          type: 'text',
          text: 'You are a helpful assistant.',
          cache_control: EPHEMERAL,
        },
      ],
    });
    // User message is untouched.
    expect(body.messages[1]).toEqual({ role: 'user', content: 'hi' });
  });

  it('handles developer-role messages the same as system', () => {
    const body = {
      messages: [{ role: 'developer', content: 'system-ish' }],
    };
    injectOpenRouterCacheControl(body);
    expect(body.messages[0].content).toEqual([
      { type: 'text', text: 'system-ish', cache_control: EPHEMERAL },
    ]);
  });

  it('injects cache_control on the last block of a multi-block array content', () => {
    const body = {
      messages: [
        {
          role: 'system',
          content: [
            { type: 'text', text: 'first' },
            { type: 'text', text: 'second' },
          ],
        },
      ],
    };
    injectOpenRouterCacheControl(body);
    const blocks = body.messages[0].content as Array<Record<string, unknown>>;
    expect(blocks[0]).toEqual({ type: 'text', text: 'first' });
    expect(blocks[1]).toEqual({ type: 'text', text: 'second', cache_control: EPHEMERAL });
  });

  it('only mutates the last system/developer message', () => {
    const body = {
      messages: [
        { role: 'system', content: 'first system' },
        { role: 'user', content: 'hi' },
        { role: 'system', content: 'last system' },
      ],
    };
    injectOpenRouterCacheControl(body);
    // The first system message is untouched.
    expect(body.messages[0]).toEqual({ role: 'system', content: 'first system' });
    // The last system message is converted.
    expect(body.messages[2].content).toEqual([
      { type: 'text', text: 'last system', cache_control: EPHEMERAL },
    ]);
  });

  it('skips array content that is empty (no block to stamp)', () => {
    const body = {
      messages: [{ role: 'system', content: [] }],
    };
    injectOpenRouterCacheControl(body);
    expect(body.messages[0].content).toEqual([]);
  });

  it('does nothing when no system/developer message exists', () => {
    const body = {
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello' },
      ],
    };
    const snapshot = JSON.parse(JSON.stringify(body));
    injectOpenRouterCacheControl(body);
    expect(body).toEqual(snapshot);
  });

  it('injects cache_control on the last tool definition when tools are present', () => {
    const body = {
      messages: [{ role: 'system', content: 'x' }],
      tools: [
        { type: 'function', function: { name: 'a' } },
        { type: 'function', function: { name: 'b' } },
      ],
    };
    injectOpenRouterCacheControl(body);
    expect(body.tools[0]).toEqual({ type: 'function', function: { name: 'a' } });
    expect(body.tools[1]).toEqual({
      type: 'function',
      function: { name: 'b' },
      cache_control: EPHEMERAL,
    });
  });

  it('does not touch tools when the array is empty', () => {
    const body = {
      messages: [{ role: 'system', content: 'x' }],
      tools: [],
    };
    injectOpenRouterCacheControl(body);
    expect(body.tools).toEqual([]);
  });

  it('injects message-mode cache_control into the latest user message', () => {
    const body = {
      messages: [
        { role: 'system', content: 'stable instructions' },
        { role: 'user', content: 'reference text' },
      ],
    };
    injectOpenRouterCacheControl(body, 'message');

    expect(body.messages[0]).toEqual({ role: 'system', content: 'stable instructions' });
    expect(body.messages[1].content).toEqual([
      { type: 'text', text: 'reference text', cache_control: EPHEMERAL },
    ]);
  });

  it('skips assistant messages in message mode', () => {
    const body = {
      messages: [
        { role: 'user', content: 'cache this' },
        { role: 'assistant', content: 'not a cache target' },
      ],
    };
    injectOpenRouterCacheControl(body, 'message');

    expect(body.messages[0].content).toEqual([
      { type: 'text', text: 'cache this', cache_control: EPHEMERAL },
    ]);
    expect(body.messages[1]).toEqual({ role: 'assistant', content: 'not a cache target' });
  });

  it('does nothing in message mode when no cacheable content exists', () => {
    const body = {
      messages: [
        { role: 'assistant', content: 'not a cache target' },
        { role: 'user', content: [] },
      ],
    };
    injectOpenRouterCacheControl(body, 'message');

    expect(body.messages).toEqual([
      { role: 'assistant', content: 'not a cache target' },
      { role: 'user', content: [] },
    ]);
  });

  it('skips malformed message-mode content without stamping invalid blocks', () => {
    const body = {
      messages: [
        { role: 'system', content: { type: 'text', text: 'not an array' } },
        { role: 'user', content: [null, ['nested']] },
      ],
    };
    injectOpenRouterCacheControl(body, 'message');

    expect(body.messages).toEqual([
      { role: 'system', content: { type: 'text', text: 'not an array' } },
      { role: 'user', content: [null, ['nested']] },
    ]);
  });

  it('exposes message-mode injection for OpenAI-compatible providers', () => {
    const body = {
      messages: [
        { role: 'system', content: 'Static instructions' },
        { role: 'user', content: 'Large reference block' },
      ],
    };
    injectOpenAiMessageCacheControl(body);

    expect(body.messages[0].content).toBe('Static instructions');
    expect(body.messages[1].content).toEqual([
      { type: 'text', text: 'Large reference block', cache_control: EPHEMERAL },
    ]);
  });
});

type Message = Record<string, unknown>;

/** Markers carried by the message array alone, ignoring tools. */
function markersInMessages(messages: Message[]): number {
  return countCacheControlMarkers({ messages });
}

/** Indexes of the messages that carry at least one cache_control marker. */
function stampedMessageIndexes(messages: Message[]): number[] {
  const indexes: number[] = [];
  messages.forEach((message, index) => {
    if (countCacheControlMarkers({ messages: [message] }) > 0) indexes.push(index);
  });
  return indexes;
}

/**
 * The shape the Hermes (mnfs-volume) client actually sends on a Qwen tool
 * loop: four Anthropic-style breakpoints across the earlier turns, plus a
 * fresh, unmarked user message at the end.
 */
function hermesMarkedBody(): Record<string, unknown> {
  return {
    model: 'qwen3.6-plus',
    messages: [
      {
        role: 'system',
        content: [{ type: 'text', text: 'stable system prompt', cache_control: EPHEMERAL }],
      },
      {
        role: 'user',
        content: [{ type: 'text', text: 'first question', cache_control: EPHEMERAL }],
      },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'first answer', cache_control: EPHEMERAL }],
      },
      {
        role: 'tool',
        tool_call_id: 'call_1',
        content: [{ type: 'text', text: 'tool output', cache_control: EPHEMERAL }],
      },
      { role: 'user', content: 'what did the tool say?' },
    ] as Message[],
    tools: [{ type: 'function', function: { name: 'read_file' } }],
  };
}

function messagesOf(body: Record<string, unknown>): Message[] {
  return body.messages as Message[];
}

describe('applyQwenCacheControlFallback (RET-1445)', () => {
  it('leaves a body that already carries four client markers byte-identical', () => {
    const body = hermesMarkedBody();
    expect(countCacheControlMarkers(body)).toBe(4);

    const before = JSON.stringify(body);
    applyQwenCacheControlFallback(body);

    expect(JSON.stringify(body)).toBe(before);
    expect(countCacheControlMarkers(body)).toBe(4);
    expect(markersInMessages(messagesOf(body))).toBe(4);
    expect(stampedMessageIndexes(messagesOf(body))).toEqual([0, 1, 2, 3]);
    // The trailing unmarked user message is the one a fifth breakpoint would have landed on.
    expect(messagesOf(body)[4]).toEqual({ role: 'user', content: 'what did the tool say?' });
  });

  it('is guarding a real regression: without the guard the same body reaches five markers', () => {
    const body = hermesMarkedBody();
    injectOpenAiMessageCacheControl(body);
    expect(countCacheControlMarkers(body)).toBe(5);
    expect(stampedMessageIndexes(messagesOf(body))).toEqual([0, 1, 2, 3, 4]);
  });

  it('treats a marker that only appears on a tool definition as a client marker', () => {
    const body: Record<string, unknown> = {
      model: 'qwen3.6-plus',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'a' }, cache_control: EPHEMERAL }],
    };
    const before = JSON.stringify(body);
    expect(countCacheControlMarkers(body)).toBe(1);

    applyQwenCacheControlFallback(body);

    expect(JSON.stringify(body)).toBe(before);
  });

  it('stamps the latest tool result of a zero-marker tool loop instead of freezing on the user', () => {
    const body: Record<string, unknown> = {
      model: 'qwen3.6-plus',
      messages: [
        { role: 'system', content: 'stable instructions' },
        { role: 'user', content: 'what is 6 times 7?' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'calculator', arguments: '{"expression":"6*7"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: '42' },
      ] as Message[],
      tools: [
        { type: 'function', function: { name: 'calculator' } },
        { type: 'function', function: { name: 'search' } },
      ],
    };

    applyQwenCacheControlFallback(body);

    const messages = messagesOf(body);
    expect(markersInMessages(messages)).toBe(1);
    expect(stampedMessageIndexes(messages)).toEqual([3]);
    expect(messages[3]).toEqual({
      role: 'tool',
      tool_call_id: 'call_1',
      content: [{ type: 'text', text: '42', cache_control: EPHEMERAL }],
    });
    // Earlier turns stay untouched, so the breakpoint moved with the conversation.
    expect(messages[0]).toEqual({ role: 'system', content: 'stable instructions' });
    expect(messages[1]).toEqual({ role: 'user', content: 'what is 6 times 7?' });
    expect(messages[2].content).toBeNull();
    expect(messages[2].tool_calls).toBeDefined();
    // The Qwen fallback never stamps tool definitions (that is OpenRouter anthropic mode).
    expect(countCacheControlMarkers(body)).toBe(1);
    expect(messages.length).toBe(4);
  });

  it('walks back past a trailing empty tool result onto the assistant that carries text', () => {
    const body: Record<string, unknown> = {
      messages: [
        { role: 'system', content: 'instructions' },
        { role: 'user', content: 'list the files' },
        {
          role: 'assistant',
          content: 'I will run ls.',
          tool_calls: [
            { id: 'call_9', type: 'function', function: { name: 'ls', arguments: '{}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call_9', content: '' },
      ] as Message[],
    };

    applyQwenCacheControlFallback(body);

    const messages = messagesOf(body);
    expect(markersInMessages(messages)).toBe(1);
    expect(stampedMessageIndexes(messages)).toEqual([2]);
    expect(messages[2].content).toEqual([
      { type: 'text', text: 'I will run ls.', cache_control: EPHEMERAL },
    ]);
    expect(messages[2].tool_calls).toBeDefined();
    expect(messages[3]).toEqual({ role: 'tool', tool_call_id: 'call_9', content: '' });
  });

  it('skips an assistant tool-call turn with empty array content and marks the previous user message', () => {
    const body: Record<string, unknown> = {
      messages: [
        { role: 'system', content: 'instructions' },
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [], tool_calls: [{ id: 'call_1' }] },
      ] as Message[],
    };

    applyQwenCacheControlFallback(body);

    const messages = messagesOf(body);
    expect(stampedMessageIndexes(messages)).toEqual([1]);
    expect(messages[2]).toEqual({ role: 'assistant', content: [], tool_calls: [{ id: 'call_1' }] });
  });

  it('marks the latest assistant text turn when the conversation ends on the assistant', () => {
    const body: Record<string, unknown> = {
      messages: [
        { role: 'system', content: 'instructions' },
        { role: 'user', content: 'question' },
        { role: 'assistant', content: [{ type: 'text', text: 'partial answer' }] },
      ] as Message[],
    };

    applyQwenCacheControlFallback(body);

    expect(stampedMessageIndexes(messagesOf(body))).toEqual([2]);
    expect(messagesOf(body)[2].content).toEqual([
      { type: 'text', text: 'partial answer', cache_control: EPHEMERAL },
    ]);
  });

  it('accepts developer-role turns like the other cache modes', () => {
    const body: Record<string, unknown> = {
      messages: [
        { role: 'developer', content: 'dev notes' },
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      ] as Message[],
    };

    applyQwenCacheControlFallback(body);

    expect(stampedMessageIndexes(messagesOf(body))).toEqual([1]);
  });

  it('adds at most one marker per request however long the conversation is', () => {
    const messages: Message[] = [{ role: 'system', content: 'instructions' }];
    for (let turn = 0; turn < 6; turn++) {
      messages.push({ role: 'user', content: 'question ' + turn });
      messages.push({ role: 'assistant', content: 'answer ' + turn });
    }
    const body: Record<string, unknown> = { messages };

    applyQwenCacheControlFallback(body);

    expect(markersInMessages(messages)).toBe(1);
    // system plus six user/assistant pairs: the newest assistant turn is index 12.
    expect(messages).toHaveLength(13);
    expect(stampedMessageIndexes(messages)).toEqual([12]);
  });

  it('skips a null-content message and stamps the previous eligible turn', () => {
    const body: Record<string, unknown> = {
      messages: [
        { role: 'system', content: 'instructions' },
        { role: 'user', content: null },
      ] as Message[],
    };

    applyQwenCacheControlFallback(body);

    expect(stampedMessageIndexes(messagesOf(body))).toEqual([0]);
    expect(messagesOf(body)[1]).toEqual({ role: 'user', content: null });
  });

  it('never stamps malformed blocks and keeps walking back to the previous message', () => {
    const body: Record<string, unknown> = {
      messages: [
        { role: 'user', content: 'question' },
        { role: 'tool', tool_call_id: 'call_1', content: [null, ['nested'], 'bare string'] },
      ] as Message[],
    };
    const malformed = messagesOf(body)[1].content;

    applyQwenCacheControlFallback(body);

    expect(stampedMessageIndexes(messagesOf(body))).toEqual([0]);
    expect(messagesOf(body)[1].content).toEqual(malformed);
    expect(markersInMessages(messagesOf(body))).toBe(1);
  });

  it('stamps the last valid object block when malformed blocks trail it', () => {
    const body: Record<string, unknown> = {
      messages: [
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'kept' }, null, ['nested']],
        },
      ] as Message[],
    };

    applyQwenCacheControlFallback(body);

    expect(messagesOf(body)[0].content).toEqual([
      { type: 'text', text: 'kept', cache_control: EPHEMERAL },
      null,
      ['nested'],
    ]);
  });

  it('ignores entries without a usable role and non-object entries', () => {
    const body: Record<string, unknown> = {
      messages: [
        { role: 'system', content: 'instructions' },
        null,
        { content: 'no role at all' },
        { role: 'model', content: 'unknown role' },
      ] as Message[],
    };

    expect(() => applyQwenCacheControlFallback(body)).not.toThrow();
    expect(stampedMessageIndexes(messagesOf(body))).toEqual([0]);
    expect(messagesOf(body)[2]).toEqual({ content: 'no role at all' });
    expect(messagesOf(body)[3]).toEqual({ role: 'model', content: 'unknown role' });
  });

  it('leaves a body with no messages array untouched, including its tools', () => {
    const body: Record<string, unknown> = {
      model: 'qwen3.6-plus',
      tools: [
        { type: 'function', function: { name: 'a' } },
        { type: 'function', function: { name: 'b' } },
      ],
    };
    const before = JSON.stringify(body);

    applyQwenCacheControlFallback(body);

    expect(JSON.stringify(body)).toBe(before);
    expect(countCacheControlMarkers(body)).toBe(0);
  });

  it('tolerates an empty or non-array messages field', () => {
    const empty: Record<string, unknown> = { messages: [] };
    applyQwenCacheControlFallback(empty);
    expect(empty).toEqual({ messages: [] });

    for (const broken of [null, 'not-an-array', 42, {}]) {
      const body: Record<string, unknown> = { model: 'qwen3.6-plus', messages: broken };
      expect(() => applyQwenCacheControlFallback(body)).not.toThrow();
      expect(body).toEqual({ model: 'qwen3.6-plus', messages: broken });
    }
  });

  it('adds nothing when every turn is empty or an ineligible role', () => {
    const body: Record<string, unknown> = {
      messages: [
        { role: 'user', content: '' },
        { role: 'assistant', content: '' },
      ] as Message[],
    };
    const before = JSON.stringify(body);

    applyQwenCacheControlFallback(body);

    expect(JSON.stringify(body)).toBe(before);
    expect(countCacheControlMarkers(body)).toBe(0);
  });
});

describe('OpenRouter injection unchanged by the Qwen guard', () => {
  it('keeps anthropic mode stamping the last system message and the last tool, leaving user alone', () => {
    const body: Record<string, unknown> = {
      messages: [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'Hi' },
      ] as Message[],
      tools: [
        { type: 'function', function: { name: 'a' } },
        { type: 'function', function: { name: 'b' } },
      ],
    };

    injectOpenRouterCacheControl(body);

    const messages = messagesOf(body);
    expect(messages[0]).toEqual({
      role: 'system',
      content: [{ type: 'text', text: 'You are helpful.', cache_control: EPHEMERAL }],
    });
    expect(messages[1]).toEqual({ role: 'user', content: 'Hi' });
    expect((body.tools as Message[])[0].cache_control).toBeUndefined();
    expect((body.tools as Message[])[1].cache_control).toEqual(EPHEMERAL);
    expect(countCacheControlMarkers(body)).toBe(2);
  });

  it('keeps message mode skipping assistant and tool turns', () => {
    const body: Record<string, unknown> = {
      messages: [
        { role: 'system', content: 'instructions' },
        { role: 'user', content: 'question' },
        { role: 'assistant', content: 'answer' },
        { role: 'tool', tool_call_id: 'call_1', content: 'result' },
      ] as Message[],
    };

    injectOpenRouterCacheControl(body, 'message');

    const messages = messagesOf(body);
    expect(stampedMessageIndexes(messages)).toEqual([1]);
    expect(messages[1].content).toEqual([
      { type: 'text', text: 'question', cache_control: EPHEMERAL },
    ]);
    expect(messages[2]).toEqual({ role: 'assistant', content: 'answer' });
    expect(messages[3]).toEqual({ role: 'tool', tool_call_id: 'call_1', content: 'result' });
  });

  it('shows why the Qwen fallback needs its own walk: message mode cannot follow a tool loop', () => {
    const toolLoop = (): Message[] => [
      { role: 'system', content: 'instructions' },
      { role: 'user', content: 'what is 6 times 7?' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1' }] },
      { role: 'tool', tool_call_id: 'call_1', content: '42' },
    ];
    const routerBody: Record<string, unknown> = { messages: toolLoop() };
    injectOpenRouterCacheControl(routerBody, 'message');
    expect(stampedMessageIndexes(messagesOf(routerBody))).toEqual([1]);

    const qwenBody: Record<string, unknown> = { messages: toolLoop() };
    applyQwenCacheControlFallback(qwenBody);
    expect(stampedMessageIndexes(messagesOf(qwenBody))).toEqual([3]);
  });
});
