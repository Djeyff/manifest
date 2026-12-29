import { inferProviderFromModel, type ModelRoute, type ReasoningEffort } from 'manifest-shared';
import type { DiscoveredModel } from '../../model-discovery/model-fetcher';
import { unambiguousRoute } from '../routing-core/route-helpers';
import { openAiModelId } from '../routing-core/public-model-id';

export {
  OPENAI_MODEL_ID_AUTO,
  SUBSCRIPTION_MODEL_SUFFIX,
  openAiModelId,
  subscriptionOpenAiModelId,
} from '../routing-core/public-model-id';

export const CODEX_REASONING_ALIAS_EFFORTS: readonly ReasoningEffort[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

const PUBLISHED_REASONING_ALIAS_MODELS: ReadonlySet<string> = new Set([
  'gpt-6.3-astra',
  'gpt-6-luna',
]);

const PARSABLE_REASONING_ALIAS_MODELS: ReadonlySet<string> = new Set([
  'gpt-6.3-astra',
  'gpt-6.2-astra',
  'gpt-6.2-sol',
  'gpt-6.1-terra',
  'gpt-6.1-sol',
  'gpt-6-astra',
  'gpt-6-sol',
  'gpt-6-luna',
  'gpt-5.6-luna',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
]);

export interface ReasoningEffortModelAlias {
  id: string;
  canonicalModel: string;
  reasoningEffort: ReasoningEffort;
  ownedBy: string;
  sourceModel: DiscoveredModel;
}

/**
 * Parse a 1-tap Codex reasoning-effort alias such as `gpt-6.3-astra-xhigh` or
 * `openai/gpt-6-luna-high` into its canonical model slug and effort level.
 * Strictly allowlisted to Codex `gpt-6*` / `gpt-5.6*` slugs so native models
 * ending in `-max` (e.g. `qwen3.8-max`) never collide.
 */
export function parseReasoningEffortModelAlias(
  modelId: string,
): { canonicalModel: string; reasoningEffort: ReasoningEffort } | null {
  let trimmed = modelId.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed.startsWith('openai/')) {
    trimmed = trimmed.slice('openai/'.length);
  }
  for (const effort of CODEX_REASONING_ALIAS_EFFORTS) {
    const suffix = `-${effort}`;
    if (!trimmed.endsWith(suffix)) continue;
    let base = trimmed.slice(0, -suffix.length);
    if (base.endsWith('-subscription')) {
      base = base.slice(0, -'-subscription'.length);
    }
    if (PARSABLE_REASONING_ALIAS_MODELS.has(base)) {
      return { canonicalModel: base, reasoningEffort: effort };
    }
  }
  return null;
}

export interface CanonicalCodexModelEntry {
  id: string;
  ownedBy: string;
  sourceModel: DiscoveredModel;
}

/**
 * Synthesize bare canonical Codex model slugs (`gpt-6.3-astra`, `gpt-6-luna`)
 * on `/v1/models` whenever an agent has that OpenAI subscription model
 * connected unambiguously (no conflicting OpenAI API-key route on the same id).
 */
export function synthesizedCanonicalCodexModels(
  models: readonly DiscoveredModel[],
): CanonicalCodexModelEntry[] {
  const out: CanonicalCodexModelEntry[] = [];
  const seenBases = new Set<string>();
  const modelList = [...models];
  for (const model of models) {
    if (model.provider !== 'openai' || model.authType !== 'subscription') continue;
    const base = model.id.trim().toLowerCase();
    if (!PUBLISHED_REASONING_ALIAS_MODELS.has(base) || seenBases.has(base)) continue;
    const resolved = unambiguousRoute(base, modelList);
    if (!resolved || resolved.provider !== 'openai' || resolved.authType !== 'subscription') {
      continue;
    }
    seenBases.add(base);
    out.push({
      id: base,
      ownedBy: model.providerName ?? model.provider,
      sourceModel: model,
    });
  }
  return out;
}

/**
 * Synthesize `/v1/models` 1-tap reasoning aliases (`gpt-6.3-astra-low..max`,
 * `gpt-6-luna-low..max`) with Hermes `#93622` `canonical_model` +
 * `reasoning_effort` metadata whenever the agent has those OpenAI subscription
 * models connected.
 */
export function synthesizedReasoningModelAliases(
  models: readonly DiscoveredModel[],
): ReasoningEffortModelAlias[] {
  const out: ReasoningEffortModelAlias[] = [];
  const seenBases = new Set<string>();
  for (const model of models) {
    if (model.provider !== 'openai' || model.authType !== 'subscription') continue;
    const base = model.id.trim().toLowerCase();
    if (!PUBLISHED_REASONING_ALIAS_MODELS.has(base) || seenBases.has(base)) continue;
    seenBases.add(base);
    const ownedBy = model.providerName ?? model.provider;
    for (const effort of CODEX_REASONING_ALIAS_EFFORTS) {
      out.push({
        id: `${base}-${effort}`,
        canonicalModel: base,
        reasoningEffort: effort,
        ownedBy,
        sourceModel: model,
      });
    }
  }
  return out;
}

export interface ExplicitModelRouteCandidate {
  provider: string;
  model: string;
  providerQualified: boolean;
}

/**
 * Resolve the `model` field of a proxy request to a route.
 *
 * Matches the provider-qualified id published by `/v1/models`
 * (`openai/gpt-5.4-nano`) first, then the bare provider-native name
 * (`gpt-5.4-nano`) when it names exactly one discovered model.
 *
 * Returns null for an unknown name, and for a bare name carried by more than
 * one connection (the same id under both an API key and a subscription) — the
 * caller cannot guess which was meant.
 */
export function routeForOpenAiModelId(
  modelId: string,
  models: readonly DiscoveredModel[],
): ModelRoute | null {
  for (const model of models) {
    if (!model.authType) continue;
    if (openAiModelId(model) !== modelId) continue;
    return {
      provider: model.provider,
      authType: model.authType,
      model: model.id,
    };
  }
  return unambiguousRoute(modelId, [...models]);
}

/**
 * Infer the provider transport and provider-native model from an explicit
 * request when the model is not yet present in the discovered catalog.
 *
 * Provider-qualified IDs use the first path segment as the transport
 * (`openrouter/anthropic/claude` → OpenRouter + `anthropic/claude`). Bare IDs
 * are accepted only when their naming convention identifies a provider.
 * Connection and auth-type checks remain the caller's responsibility.
 */
export function explicitModelRouteCandidate(modelId: string): ExplicitModelRouteCandidate | null {
  if (modelId.startsWith('custom:')) {
    const slashIndex = modelId.indexOf('/');
    if (slashIndex <= 0) return null;
    return {
      provider: modelId.slice(0, slashIndex),
      model: modelId,
      providerQualified: true,
    };
  }

  const slashIndex = modelId.indexOf('/');
  if (slashIndex > 0 && slashIndex < modelId.length - 1) {
    return {
      provider: modelId.slice(0, slashIndex).toLowerCase(),
      model: modelId.slice(slashIndex + 1),
      providerQualified: true,
    };
  }

  const provider = inferProviderFromModel(modelId);
  return provider ? { provider, model: modelId, providerQualified: false } : null;
}
