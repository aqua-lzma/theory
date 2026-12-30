// OpenRouter client (OpenAI-compatible) with per-call usage/cost logging into llm_calls.
// Set usage.include so OpenRouter returns cost figures when the model/provider supports it.
import OpenAI from 'openai';

// App attribution per https://openrouter.ai/docs/app-attribution: HTTP-Referer is
// REQUIRED (it is the app's identifier and the source of its icon/favicon);
// X-OpenRouter-Title sets the display name (X-Title kept for back-compat).
// visibility 'hidden' only applies on the very first request that creates the app.
export function openRouterHeaders(config) {
  const headers = { 'X-Title': config.openrouter?.title ?? 'Theory' };
  if (config.openrouter?.title) headers['X-OpenRouter-Title'] = config.openrouter.title;
  if (config.openrouter?.visibility) headers['X-OpenRouter-App-Visibility'] = config.openrouter.visibility;
  if (config.openrouter?.referer) headers['HTTP-Referer'] = config.openrouter.referer;
  return headers;
}

export function createLlm({ config, store, log }) {
  if (!config.openrouterKey) throw new Error('OPENROUTER_API_KEY is not set — put it in .env');
  const client = new OpenAI({
    apiKey: config.openrouterKey,
    baseURL: 'https://openrouter.ai/api/v1',
    timeout: 120_000,
    maxRetries: 2,
    defaultHeaders: openRouterHeaders(config),
  });

  async function chat({
    purpose = 'generation',
    trigger = null,
    model,
    messages,
    tools,
    temperature,
    maxTokens,
    extra = {},
  }) {
    const t0 = Date.now();
    // Reasoning is OFF by default (casual chat needs none and thinking models burn
    // completion tokens on it). config.model.reasoning ('low'|'medium'|'high') or a
    // per-call extra override can turn it back on.
    const effort = config.model.reasoning;
    const reasoning =
      extra.reasoning ?? (effort && effort !== 'none' ? { effort } : { enabled: false });
    const res = await client.chat.completions.create({
      model: model || config.model.id,
      messages,
      temperature: temperature ?? config.model.temperature ?? 0.9,
      max_tokens: maxTokens ?? config.model.maxTokens ?? 800,
      ...(tools?.length ? { tools: tools.map(toOpenAiTool) } : {}),
      reasoning,
      ...extra,
      usage: { include: true },
    });
    const usage = res.usage || {};
    store.recordLlmCall({
      purpose,
      trigger,
      model: res.model || model || config.model.id,
      prompt_tokens: usage.prompt_tokens ?? null,
      completion_tokens: usage.completion_tokens ?? null,
      total_tokens: usage.total_tokens ?? null,
      cost: typeof usage.cost === 'number' ? usage.cost : null,
      duration_ms: Date.now() - t0,
    });
    log.debug(
      { purpose, model: res.model, tokens: usage.total_tokens, cost: usage.cost, ms: Date.now() - t0 },
      'llm call'
    );
    return res;
  }

  // Embeddings via the same OpenRouter key (POST /v1/embeddings). dims defaults to
  // config.embedding.dims — never the API default (1536), which would silently
  // break similarity against stored vectors.
  async function embed({ input, model, dims }) {
    const t0 = Date.now();
    const res = await client.embeddings.create({
      model: model || config.embedding.model,
      input,
      dimensions: dims ?? config.embedding.dims,
    });
    const usage = res.usage || {};
    store.recordLlmCall({
      purpose: 'embedding',
      trigger: null,
      model: res.model || model || config.embedding.model,
      prompt_tokens: usage.prompt_tokens ?? null,
      completion_tokens: null,
      total_tokens: usage.prompt_tokens ?? null,
      cost: typeof usage.cost === 'number' ? usage.cost : null,
      duration_ms: Date.now() - t0,
    });
    log.debug(
      { model: res.model, tokens: usage.prompt_tokens, cost: usage.cost, ms: Date.now() - t0 },
      'embedding call'
    );
    return res.data.map((d) => Float32Array.from(d.embedding));
  }

  return { chat, embed };
}

function toOpenAiTool(tool) {
  return {
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  };
}
