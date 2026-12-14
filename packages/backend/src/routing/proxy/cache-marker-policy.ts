/**
 * Cache-marker policy for OpenAI-compatible upstreams.
 *
 * Alibaba (DashScope / Qwen) is the fleet's implicit-cache provider whose
 * conversation caching depends on Anthropic-style `cache_control` breakpoints
 * in the OpenAI-compatible wire shape, and it is the one that accepts them
 * untouched. OpenRouter documents the same shape and the gateway injects it
 * there itself. Every other OpenAI-compatible upstream is a relay: some
 * reject the block array with a 400, and MiniMax is unproven. Markers are
 * therefore stripped on the way out for those upstreams, unless the operator
 * allowlists the endpoint key.
 *
 * The allowlist is read from the environment so a provider whose cache rate
 * regresses can be flipped back without a code change and without a restart
 * of the gateway's routing logic.
 */

/**
 * Endpoint keys whose upstream honours `cache_control` markers as sent.
 *
 * Alibaba (DashScope / Qwen) is the fleet's only implicit-cache provider that
 * also accepts the Anthropic-style breakpoint array. OpenRouter is listed
 * because the gateway injects Anthropic-style markers there itself
 * (`injectOpenRouterCacheControl`) and OpenRouter documents that shape — the
 * gateway's own injection must survive the client-marker strip, and the
 * Anthropic breakpoint cap (max 4) is enforced against the client markers that
 * arrive with the request.
 */
export const CACHE_MARKER_HONOURING_ENDPOINT_KEYS: readonly string[] = [
  'qwen',
  'qwen-subscription',
  'openrouter',
];

/** Comma-separated endpoint keys that keep their `cache_control` markers. */
export const CACHE_MARKER_ALLOWLIST_ENV = 'MANIFEST_CACHE_MARKER_ALLOWLIST';

function normalizeKey(key: string): string {
  return key.trim().toLowerCase();
}

/** Endpoint keys the operator allowlisted (lowercase, no blanks). */
export function cacheMarkerAllowlist(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
  const raw = env[CACHE_MARKER_ALLOWLIST_ENV] ?? '';
  const entries = raw
    .split(',')
    .map((value) => normalizeKey(value))
    .filter((value) => value.length > 0);
  return new Set(entries);
}

/**
 * True when `cache_control` markers must be removed before the body is
 * forwarded to this upstream.
 */
export function shouldStripCacheMarkers(
  endpointKey: string,
  allowlist: ReadonlySet<string> = cacheMarkerAllowlist(),
): boolean {
  const key = normalizeKey(endpointKey);
  if (CACHE_MARKER_HONOURING_ENDPOINT_KEYS.includes(key)) return false;
  return !allowlist.has(key);
}

function stripFromRecord(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  if (!('cache_control' in record)) return value;
  const { cache_control: _marker, ...rest } = record;
  return rest;
}

function stripMessage(message: unknown): unknown {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return message;
  const source = message as Record<string, unknown>;
  const next: Record<string, unknown> = { ...source };
  if ('cache_control' in next) delete next.cache_control;
  if (Array.isArray(next.content)) {
    next.content = (next.content as unknown[]).map((part) => stripFromRecord(part));
  }
  if (Array.isArray(next.tool_calls)) {
    next.tool_calls = (next.tool_calls as unknown[]).map((toolCall) => {
      if (toolCall === null || typeof toolCall !== 'object' || Array.isArray(toolCall))
        return toolCall;
      const call = toolCall as Record<string, unknown>;
      const nextCall: Record<string, unknown> = { ...call };
      if ('cache_control' in nextCall) delete nextCall.cache_control;
      if (call.function && typeof call.function === 'object' && !Array.isArray(call.function)) {
        nextCall.function = stripFromRecord(call.function);
      }
      return nextCall;
    });
  }
  return next;
}

function stripTool(tool: unknown): unknown {
  if (tool === null || typeof tool !== 'object' || Array.isArray(tool)) return tool;
  const source = tool as Record<string, unknown>;
  const next: Record<string, unknown> = { ...source };
  if ('cache_control' in next) delete next.cache_control;
  if (source.function && typeof source.function === 'object' && !Array.isArray(source.function)) {
    next.function = stripFromRecord(source.function);
  }
  return next;
}

/**
 * Returns a copy of the body with every `cache_control` marker removed from
 * message/input content parts, message/input objects, tool-call payloads and
 * the tools array. The input body is never mutated. Nothing else in the body
 * changes.
 */
export function stripCacheControlMarkers(body: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...body };
  if ('cache_control' in next) delete next.cache_control;
  if (Array.isArray(body.messages)) {
    next.messages = (body.messages as unknown[]).map((message) => stripMessage(message));
  }
  if (Array.isArray(body.input)) {
    next.input = (body.input as unknown[]).map((item) => stripMessage(item));
  }
  if (Array.isArray(body.tools)) {
    next.tools = (body.tools as unknown[]).map((tool) => stripTool(tool));
  }
  return next;
}

/** Number of `cache_control` markers present in a body (for measurement). */
export function countCacheControlMarkers(body: Record<string, unknown>): number {
  let count = 0;
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    if ('cache_control' in record) count += 1;
    Object.values(record).forEach(walk);
  };
  if ('cache_control' in body) count += 1;
  walk(body.messages);
  walk(body.input);
  walk(body.tools);
  return count;
}
