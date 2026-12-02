import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const DOCK = 'conversation.input.dock';
const TAIL = 'conversation.chat.turnTail';
const finished = 'Compare the options and verify the chosen result. '.repeat(5);
const streaming = 'Reasoning still being written. '.repeat(8);

function loadClient(fetch) {
  let definition;
  const slots = new Map();
  const states = [];
  let effects;
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useMemo: (select) => select(),
    useState: (initial) => [initial, (value) => states.push(value)],
    useEffect: (effect) => effects.push(effect),
  };
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: (module) => { definition = module; } } },
    document: { baseURI: 'http://127.0.0.1/', querySelector: () => ({}) },
    URL, AbortController, setTimeout, clearTimeout, console, fetch,
  });
  definition.factory((name) => name === 'react' ? react : {}).apply({ slots: {
    inject: (_name, register) => register(),
    register: ({ name }, component) => slots.set(name, component),
  } });

  function mount(name, props) {
    assert.ok(slots.has(name), `missing ${name} contribution`);
    effects = [];
    function render(element) {
      if (Array.isArray(element)) return element.map(render);
      if (typeof element?.type === 'function') return render(element.type(element.props));
      if (typeof element?.type === 'string') return { ...element, children: element.children.map(render) };
      return element;
    }
    const view = render(slots.get(name)(props));
    const disposers = effects.map((effect) => effect());
    return { view, dispose: () => disposers.forEach((dispose) => dispose?.()) };
  }
  return { slots, states, mount };
}

function assistant(step, text, status) {
  return {
    key: `assistant:${step}`, kind: 'assistant-step',
    data: { step, status, time: Date.now(), blocks: [{ kind: 'reasoning', text }] },
  };
}

function slotProps({ turn = 2, running = false, steps = [] } = {}) {
  const nodes = new Map(steps.map((step) => [step.key, step]));
  const snapshot = {
    nodes,
    locations: { getTurn: (id) => id === 2 ? [...nodes.keys()] : [] },
    timeline: { turnOrder: [1, 2] },
  };
  return {
    turn: { turn },
    sessionId: 'test-session',
    session: { running },
    useChat: (select) => select(snapshot),
  };
}

test('adds summary surfaces without replacing the native assistant or translation renderer', () => {
  assert.deepEqual([...loadClient().slots.keys()].sort(), [TAIL, DOCK].sort());
});

test('the progress panel and the turn footer share a started request across unmount', async () => {
  const requests = [];
  const client = loadClient((url, options) => new Promise((resolve, reject) => {
    requests.push({ path: new URL(url).pathname, body: JSON.parse(options.body), resolve });
    options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
  }));
  const finishedStep = assistant(0, finished, 'settled');
  const runningStep = assistant(1, streaming, 'running');
  const dock = client.mount(DOCK, slotProps({ running: true, steps: [finishedStep, runningStep] }));
  assert.ok(dock.view);
  assert.deepEqual(requests.map(({ body }) => body.text), [finished]);
  dock.dispose();
  await new Promise(setImmediate);

  const footer = client.mount(TAIL, slotProps({ steps: [finishedStep] }));
  assert.equal(footer.view.type, 'details');
  assert.deepEqual(requests.map(({ path, body }) => ({ path, body })), [{
    path: '/dsh-think-summary/summarize',
    body: { text: finished, sessionId: 'test-session' },
  }]);
  requests[0].resolve({ ok: true, json: async () => ({ bullets: ['已验证结果。'] }) });
  await new Promise(setImmediate);
  assert.ok(client.states.some((value) => value.status === 'ok' && value.bullets[0] === '已验证结果。'));
  footer.dispose();
});

test('hides the dock when idle and ignores short or unrelated reasoning in the footer', () => {
  const client = loadClient(() => assert.fail('unexpected summary request'));
  const steps = [assistant(0, finished, 'settled')];
  assert.equal(client.mount(DOCK, slotProps({ steps })).view, null);
  assert.equal(client.mount(TAIL, slotProps({ steps, turn: 1 })).view, null);
  assert.equal(client.mount(TAIL, slotProps({ steps: [assistant(0, 'short', 'settled')] })).view, null);
});
