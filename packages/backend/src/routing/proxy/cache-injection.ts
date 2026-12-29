/**
 * Cache control injection utilities for providers that support
 * prompt caching via the OpenAI-compatible format.
 */

import { countCacheControlMarkers } from './cache-marker-policy';

const CACHE_CONTROL = { type: 'ephemeral' } as const;

type OpenRouterCacheMode = 'anthropic' | 'message';

/**
 * Roles the Qwen fallback is allowed to stamp. A tool-loop conversation ends
 * on a tool result or on an assistant turn that carries text, so both must be
 * eligible for the breakpoint to follow the conversation.
 */
const TOOL_LOOP_CACHEABLE_ROLES: readonly string[] = [
  'system',
  'developer',
  'user',
  'assistant',
  'tool',
];

function injectCacheControlIntoContent(message: Record<string, unknown>): boolean {
  if (typeof message.content === 'string') {
    message.content = [
      {
        type: 'text',
        text: message.content,
        cache_control: CACHE_CONTROL,
      },
    ];
    return true;
  }

  if (!Array.isArray(message.content)) return false;
  const blocks = message.content as Array<Record<string, unknown>>;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
    block.cache_control = CACHE_CONTROL;
    return true;
  }
  return false;
}

/**
 * Same stamping rules as injectCacheControlIntoContent, but an empty string
 * counts as "no content": an assistant tool-call-only turn or an empty tool
 * result must not become the cache breakpoint.
 */
function stampCacheableContent(message: Record<string, unknown>): boolean {
  if (typeof message.content === 'string' && message.content.length === 0) return false;
  return injectCacheControlIntoContent(message);
}

/**
 * Injects cache_control breakpoints into an OpenAI-format body for
 * OpenRouter requests targeting models that require explicit prompt caching.
 */
export function injectOpenRouterCacheControl(
  body: Record<string, unknown>,
  mode: OpenRouterCacheMode = 'anthropic',
): void {
  const messages = body.messages as Array<Record<string, unknown>> | undefined;
  if (!messages) return;

  if (mode === 'message') {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg.role !== 'system' && msg.role !== 'developer' && msg.role !== 'user') continue;
      if (injectCacheControlIntoContent(msg)) return;
    }
    return;
  }

  // Find the last system/developer message and inject cache_control on its content
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== 'system' && msg.role !== 'developer') continue;

    injectCacheControlIntoContent(msg);
    break;
  }

  // Inject cache_control on the last tool definition
  const tools = body.tools as Array<Record<string, unknown>> | undefined;
  if (tools && tools.length > 0) {
    tools[tools.length - 1].cache_control = CACHE_CONTROL;
  }
}

/**
 * Adds a single cache_control breakpoint to the latest cacheable message of an
 * OpenAI-format body, walking the conversation backwards. Unlike the shared
 * OpenRouter message mode, this walk accepts assistant and tool turns, so a
 * tool-loop conversation (system, user, assistant tool call, tool result)
 * keeps its breakpoint on the newest prefix instead of freezing on the first
 * user message. Stamps at most one marker per request; a missing or non-array
 * messages field is a no-op.
 */
export function injectOpenAiMessageCacheControl(body: Record<string, unknown>): void {
  const messages = body.messages;
  if (!Array.isArray(messages)) return;

  for (let i = messages.length - 1; i >= 0; i--) {
    const candidate = messages[i];
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    const message = candidate as Record<string, unknown>;
    if (typeof message.role !== 'string') continue;
    if (!TOOL_LOOP_CACHEABLE_ROLES.includes(message.role)) continue;
    if (stampCacheableContent(message)) return;
  }
}

/**
 * Qwen (DashScope) fallback injection: add the gateway breakpoint only when the
 * client supplied none. A Hermes (mnfs-volume) request already carries its own
 * cache_control markers, and stamping a fifth one on top pushes the
 * conversation past the provider breakpoint cap and rewrites the cached prefix.
 * When any marker is present the messages are left untouched.
 */
export function applyQwenCacheControlFallback(body: Record<string, unknown>): void {
  if (countCacheControlMarkers(body) > 0) return;
  injectOpenAiMessageCacheControl(body);
}
