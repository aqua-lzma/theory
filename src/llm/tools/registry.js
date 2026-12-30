// Tool registry: builds the per-generation map of name -> {name, description, parameters, handler}.
// Handlers receive parsed args and return plain objects (thrown errors become error results).
import { createDiscordTools } from './discord.js';
import { createMemoryTools } from './memory.js';
import { createWebTools } from './web.js';

export function buildRegistry(ctx) {
  const registry = new Map();
  for (const tool of [...createDiscordTools(ctx), ...createMemoryTools(ctx), ...createWebTools(ctx)]) {
    if (registry.has(tool.name)) throw new Error(`duplicate tool name: ${tool.name}`);
    registry.set(tool.name, tool);
  }
  return registry;
}
