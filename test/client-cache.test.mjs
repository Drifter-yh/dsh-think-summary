import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const reasoning = '一段用于验证摘要缓存的合成记录。'.repeat(14);

async function renderSettledReasoning({ ageHours, payload }) {
  let definition;
  let render;
  let effect;
  const requests = [];
  const states = [];
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children: children.flat() }),
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useState: (initial) => [initial, (value) => states.push(value)],
    useEffect: (fn) => { effect = fn; },
    Fragment: Symbol('Fragment'),
  };
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: (module) => { definition = module; } } },
    document: { baseURI: 'http://127.0.0.1/', querySelector: () => ({}) },
    URL, AbortController, setTimeout, clearTimeout, console,
    fetch: async (url) => {
      requests.push(new URL(url).pathname);
      return { ok: true, json: async () => payload };
    },
  });
  definition.factory((name) => name === 'react' ? react : {}).apply({ slots: {
    inject: (_name, register) => register(),
    register: (options, component) => { if (options.key === 'assistant-step') render = component; },
  } });
  const entry = render({ node: { data: {
    status: 'settled', time: Date.now() - ageHours * 3600e3,
    blocks: [{ kind: 'reasoning', text: reasoning }],
  } } });
  const row = entry.type(entry.props).children[0].children[0];
  row.type(row.props);
  const dispose = effect();
  await new Promise(setImmediate);
  dispose?.();
  return { requests, states };
}

test('a fresh client restores an old summary through a cache-only request', async () => {
  const { requests, states } = await renderSettledReasoning({ ageHours: 4, payload: { bullets: ['已缓存。'], cached: true } });
  assert.deepEqual(requests, ['/dsh-think-summary/lookup']);
  assert.ok(states.some((state) => state.status === 'ok' && state.bullets[0] === '已缓存。'));
});

test('a cache miss for old reasoning keeps the original preview without a generation request', async () => {
  const { requests, states } = await renderSettledReasoning({ ageHours: 4, payload: { skipped: 'cache-miss' } });
  assert.deepEqual(requests, ['/dsh-think-summary/lookup']);
  assert.ok(states.every((state) => state.status !== 'paused' && state.status !== 'error'));
});

test('recent settled reasoning can still request a fresh summary', async () => {
  const { requests } = await renderSettledReasoning({ ageHours: 1, payload: { bullets: ['即时摘要。'] } });
  assert.deepEqual(requests, ['/dsh-think-summary/summarize']);
});
