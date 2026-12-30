// OpenRouter client (OpenAI-compatible) with per-call usage/cost logging into llm_calls.
// Set usage.include so OpenRouter returns cost figures when the model/provider supports it.
import OpenAI from 'openai';

export function createLlm({ config, store, log }) {
  if (!config.openrouterKey) throw new Error('OPENROUTER_API_KEY is not set — put it in .env');

  const client = new OpenAI({
    apiKey: config.openrouterKey,
    baseURL: 'https://openrouter.ai/api/v1',
    timeout: 120_000,
    maxRetries: 2,
    defaultHeaders: { 'X-Title': 'theory-discord-bot' },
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

  // Embeddings via the same OpenRouter key (POST /v1/embeddings). dims must be
  // passed explicitly by callers — the API default is 1536 and a dims change
  // silently breaks similarity against stored vectors.
  async function embed({ input, model, dims }) {
    const t0 = Date.now();
    const res = await client.embeddings.create({
      model: model || config.embedding.model,
      input,
      ...(dims ? { dimensions: dims } : {}),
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
