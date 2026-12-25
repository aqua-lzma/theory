// The tool loop: model <-> tools until final text, empty text (silence), or cap.
// Tool errors are fed back as tool results (never thrown) so the model can recover.
// Silence is meaningful: for proactive triggers it means "nothing to say".
// Every step is recorded in a trace (tool calls with args/results, scratch text,
// nudges) which the pipeline logs tab-indented under the generation header.
// Invariant: text that arrives alongside tool_calls is scratch and is never posted —
// including on the final iteration.

async function executeTool(registry, name, args, log) {
  try {
    const tool = registry.get(name);
    if (!tool) return { error: `unknown tool: ${name}` };
    const result = await tool.handler(args);
    log.debug({ tool: name, result }, 'tool executed');
    return result ?? { ok: true };
  } catch (err) {
    log.warn({ tool: name, err: err.message }, 'tool failed');
    return { error: err.message || String(err) };
  }
}

// Exception-safe clip: tool results are model-influenced and must never be able
// to kill the generation via a JSON.stringify throw.
function clip(v, n = 160) {
  try {
    return JSON.stringify(v)?.slice(0, n) ?? 'undefined';
  } catch {
    return String(v).slice(0, n);
  }
}

export async function runToolLoop({ llm, log, tools, registry, messages, trigger, maxIterations = 6 }) {
  const msgs = [...messages];
  const trace = [];
  let nudged = false;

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
    const scratch = (choice.content || '').trim();

    if (calls.length) {
      // Text arriving alongside tool_calls is scratch — never posted, even on
      // the final (tool-less) call, where a stray tool_calls means silence.
      if (scratch) trace.push(`\tscratch${isLast ? ' (final, discarded)' : ''}: ${scratch.slice(0, 160)}`);
      if (isLast) {
        trace.push('\tsilence: tool_calls on the tool-less final call — treated as scratch');
        return { reply: '', trace };
      }
      msgs.push({ role: 'assistant', content: choice.content ?? null, tool_calls: calls });
      for (const call of calls) {
        const name = call.function?.name;
        let args = {};
        if (call.function?.arguments) {
          try {
            args = JSON.parse(call.function.arguments);
          } catch {
            trace.push(`\ttool ${name}: invalid JSON arguments`);
            msgs.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ error: 'arguments were not valid JSON' }) });
            continue;
          }
        }
        const result = await executeTool(registry, name, args, log);
        trace.push(`\ttool ${name} ${clip(args)} => ${clip(result)}`);
        msgs.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
      }
      continue;
    }

    if (scratch) return { reply: scratch, trace };

    // Empty answer: nudge ONCE on mentions (we must respond), otherwise silence.
    if (!isLast && trigger === 'mention' && !nudged) {
      nudged = true;
      trace.push('\tnudge: empty reply — retrying (mention requires an answer)');
      msgs.push({ role: 'assistant', content: null });
      msgs.push({
        role: 'user',
        content: '[System: you were @mentioned. Post something in the channel now — even a short reaction counts.]',
      });
      continue;
    }
    trace.push(isLast ? '\tsilence: iteration cap reached' : '\tsilence: model chose not to speak');
    return { reply: '', trace };
  }
}
