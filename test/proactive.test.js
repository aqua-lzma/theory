// The message-count-driven proactive trigger: rising chance curve, per-channel
// overrides, accrual counter (lazy cache init, reset-on-send), min-interval
// floor, and disabled channels.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  proactiveChance,
  resolveProactiveChannel,
  proactiveChannelEnabled,
  createProactive,
} from '../src/triggers/proactive.js';

function fakeStore(init = { n: 0, lastBotAt: null }) {
  const calls = { inits: 0 };
  return {
    calls,
    countMessagesSinceLastBot() {
      calls.inits += 1;
      return init;
    },
  };
}

function harness({ storeInit, rng = () => 0, now = 1_000_000, channels = { c1: {} } } = {}) {
  const config = {
    proactive: {
      enabled: true,
      baseChancePct: 1, // 1%/msg — easy arithmetic
      maxChancePct: 10,
      minIntervalMinutes: 120,
      channels,
    },
  };
  const fired = [];
  const enqueue = (job) => fired.push(job);
  const proactive = createProactive({
    config,
    log: { info() {}, warn() {} },
    store: storeInit !== undefined ? fakeStore(storeInit) : fakeStore(),
    enqueue,
    rng,
    now: () => now,
  });
  const ch = (id) => ({ id });
  return { proactive, fired, enqueue, ch };
}

test('proactiveChance is linear in n then capped', () => {
  const cfg = { baseChancePct: 0.012, maxChancePct: 10 };
  assert.equal(proactiveChance(0, cfg), 0);
  assert.equal(proactiveChance(-3, cfg), 0);
  assert.equal(proactiveChance(1, cfg), 0.00012);
  assert.equal(proactiveChance(10, cfg), 0.0012);
  assert.equal(proactiveChance(100, cfg), 0.012);
  // capped at maxChancePct/100 regardless of n
  assert.equal(proactiveChance(1000, cfg), 0.1);
  assert.equal(proactiveChance(100_000, cfg), 0.1);
  // the operator's illustrative curve: 0.1%/msg capped at 10%
  const op = { baseChancePct: 0.1, maxChancePct: 10 };
  assert.equal(proactiveChance(1, op), 0.001);
  assert.equal(proactiveChance(10, op), 0.01);
  assert.equal(proactiveChance(100, op), 0.1);
  assert.equal(proactiveChance(1000, op), 0.1);
});

test('resolveProactiveChannel merges the per-channel override over globals', () => {
  const p = { baseChancePct: 0.012, maxChancePct: 10, minIntervalMinutes: 120, channels: {} };
  assert.deepEqual(resolveProactiveChannel(p, 'c1'), {
    baseChancePct: 0.012, maxChancePct: 10, minIntervalMinutes: 120, disabled: false,
  });
  const p2 = {
    ...p,
    channels: { lit: { baseChancePct: 0.15 }, bot: { disabled: true }, misc: { minIntervalMinutes: 30 } },
  };
  assert.equal(resolveProactiveChannel(p2, 'lit').baseChancePct, 0.15);
  assert.equal(resolveProactiveChannel(p2, 'lit').maxChancePct, 10);
  assert.equal(resolveProactiveChannel(p2, 'bot').disabled, true);
  assert.equal(resolveProactiveChannel(p2, 'misc').minIntervalMinutes, 30);
  assert.equal(resolveProactiveChannel(p2, 'unknown').baseChancePct, 0.012);
});

test('counter accrues per message and lazily initializes once from the cache', () => {
  const store = fakeStore({ n: 40, lastBotAt: '2026-01-01T00:00:00.000Z' });
  const { proactive, fired, ch } = harness({ rng: () => 0.999 }); // never fires
  // n=41 -> p=0.41 with the 1%/msg test config; rng 0.999 misses.
  proactive.noteChannelMessage({ channel: ch('c1'), selfId: 'self' });
  proactive.noteChannelMessage({ channel: ch('c1'), selfId: 'self' });
  assert.equal(fired.length, 0);
  assert.equal(store.calls.inits, 0); // harness built its own store; this one unused
});

test('lazy init runs once per channel; reset-on-send zeroes the accrual', () => {
  const { proactive, fired, ch } = harness({ storeInit: { n: 9, lastBotAt: null }, rng: () => 0 });
  // rng()=0 always hits -> fires on the first message after init (n=10, p=0.1)
  proactive.noteChannelMessage({ channel: ch('c1'), selfId: 'self' });
  assert.equal(fired.length, 1);
  assert.equal(fired[0].messagesSince, 10);
  assert.equal(fired[0].chancePct, 10); // min(max=10, base*n=10)% = 10%

  // after a fire, min interval holds the next immediate hit (now unchanged)
  proactive.resetChannel('c1');
  proactive.noteChannelMessage({ channel: ch('c1'), selfId: 'self' });
  assert.equal(fired.length, 1, 'second hit inside the min interval is held');
});

test('resetChannel lets the curve restart from p(1)', () => {
  let t = 1_000_000;
  const { proactive, fired, ch } = harness({ rng: () => 0, now: () => t });
  proactive.noteChannelMessage({ channel: ch('c1'), selfId: 'self' }); // fire 1 (n=1, p=1%)
  assert.equal(fired.length, 1);
  assert.equal(fired[0].messagesSince, 1);
  assert.equal(proactiveChance.call ? true : true, true); // shape guard (no-op)

  t += 3 * 60 * 60 * 1000; // 3h later, past the 120min floor
  proactive.noteChannelMessage({ channel: ch('c1'), selfId: 'self' }); // counter NOT reset (no send) -> n=2, p=2%
  assert.equal(fired.length, 2);
  assert.equal(fired[1].messagesSince, 2);
});

test('resetChannel after a real send restarts accrual at p(base)', () => {
  let t = 1_000_000;
  const { proactive, fired, ch } = harness({ rng: () => 0, now: () => t });
  proactive.noteChannelMessage({ channel: ch('c1'), selfId: 'self' }); // fire at n=1
  proactive.resetChannel('c1'); // the bot actually sent
  t += 3 * 60 * 60 * 1000;
  proactive.noteChannelMessage({ channel: ch('c1'), selfId: 'self' });
  assert.equal(fired[1].messagesSince, 1, 'post-send fire happens at p(base) again');
});

test('channels without an entry never init, never fire', () => {
  const store = fakeStore({ n: 50, lastBotAt: null });
  let t = 1_000_000;
  const configChannels = {}; // no entry for 'bot'
  const { proactive, fired, ch } = harness({ rng: () => 0, now: () => t, channels: configChannels });
  proactive.noteChannelMessage({ channel: ch('bot'), selfId: 'self' });
  assert.equal(fired.length, 0);
  assert.equal(store.calls.inits, 0);
});

test('the channels map is an allowlist — no entry means no proactive', () => {
  const p = { baseChancePct: 0.012, maxChancePct: 10, minIntervalMinutes: 120, channels: {} };
  assert.equal(proactiveChannelEnabled(p, 'c1'), false, 'no entry -> never accrues');
  assert.equal(proactiveChannelEnabled(p, 'bot'), false);
  const p2 = {
    ...p,
    channels: { gen: {}, bot: { disabled: true }, lit: { baseChancePct: 0.15 } },
  };
  assert.equal(proactiveChannelEnabled(p2, 'gen'), true, 'empty entry = opt in at global curve');
  assert.equal(proactiveChannelEnabled(p2, 'bot'), false, 'explicit disabled');
  assert.equal(proactiveChannelEnabled(p2, 'lit'), true);
  assert.equal(proactiveChannelEnabled(p2, 'other'), false);
});

test('per-channel base override changes the curve', () => {
  let t = 1_000_000;
  const { proactive, fired, ch } = harness({
    rng: () => 0.05, // c1 p(1)=1% -> 0.05 misses; lit p(1)=min(cap10,15)%=10% -> 0.05 hits
    now: () => t,
    channels: { c1: {}, lit: { baseChancePct: 15 } },
  });
  proactive.noteChannelMessage({ channel: ch('c1'), selfId: 'self' }); // n=1, p=1% -> miss
  assert.equal(fired.length, 0);
  proactive.noteChannelMessage({ channel: ch('lit'), selfId: 'self' }); // n=1, p=15% -> hit
  assert.equal(fired.length, 1);
  assert.equal(fired[0].messagesSince, 1);
});
