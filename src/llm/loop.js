// The tool loop: model <-> tools until final text, empty text (silence), or cap.
// Tool errors are fed back as tool results (never thrown) so the model can recover.
// Silence is meaningful: for proactive triggers it means "nothing to say".
export async function runToolLoop({ llm, log, tools, registry, messages, trigger, maxIterations = 6 }) {
  const msgs = [...messages];
  for (let i = 0; i <= maxIterations; i++) {
    const isLast = i === maxIterations;
    const res = await llm.chat({
      purpose: isLast ? 'generation-final' : 'generation',
      trigger,
      messages: msgs,
      tools: isLast ? undefined : tools,
    });
    const choice = res.choices?.[0]?.message;
    if (!choice) throw new Error('model returned no choices');

    const calls = choice.tool_calls || [];
    if (calls.length && !isLast) {
      msgs.push({ role: 'assistant', content: choice.content ?? null, tool_calls: calls });
      for (const call of calls) {
        const result = await executeTool(registry, call, log);
        msgs.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
      }
      continue;
    }

    const text = (choice.content || '').trim();
    if (text) return text;

    // Empty answer: nudge once on mentions (we must respond), otherwise accept silence.
    if (!isLast && trigger === 'mention') {
      msgs.push({ role: 'assistant', content: '' });
      msgs.push({
        role: 'user',
        content: '[System: you were @mentioned. Post something in the channel now — even a short reaction counts.]',
      });
      continue;
    }
    return '';
  }
  return '';
}

async function executeTool(registry, call, log) {
  const name = call.function?.name;
  try {
    const tool = registry.get(name);
    if (!tool) return { error: `unknown tool: ${name}` };
    let args = {};
    if (call.function?.arguments) {
      try {
        args = JSON.parse(call.function.arguments);
      } catch {
        return { error: 'arguments were not valid JSON' };
      }
    }
    const result = await tool.handler(args);
    log.debug({ tool: name, result }, 'tool executed');
    return result ?? { ok: true };
  } catch (err) {
    log.warn({ tool: name, err: err.message }, 'tool failed');
    return { error: err.message || String(err) };
  }
}
