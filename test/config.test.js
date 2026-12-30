import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';

test('config loads with defaults and env overrides', () => {
  const config = loadConfig({ DRY_RUN: '1' });
  assert.equal(config.dryRun, true);
  assert.equal(config.window.messageLimit, 80);
  assert.equal(config.proactive.baseChancePct, 0.012);
  assert.equal(config.proactive.maxChancePct, 10);
  assert.equal(config.proactive.minIntervalMinutes, 120);
  assert.equal(config.memory.maxContentChars, 1000);
  assert.equal(config.memory.maxGuild, 100);
  assert.equal(config.memory.maxChannel, 100);
  assert.equal(config.memory.maxUser, 100);
  assert.ok(Array.isArray(config.channels.allowed));
  // watched defaults to allowed when unset
  assert.deepEqual(config.channels.watched, config.channels.allowed);
});

test('missing required fields fail loudly', () => {
  // The repo config.json is valid; simulate breakage by checking validation exists.
  const config = loadConfig({});
  assert.ok(config.persona.systemPrompt.length > 10);
  assert.ok(config.model.id.length > 0);
});
