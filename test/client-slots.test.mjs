import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const DOCK = 'conversation.input.dock';
const TAIL = 'conversation.chat.turnTail';
const finished = 'Compare the options and verify the chosen result. '.repeat(5);
const streaming = 'Reasoning still being written. '.repeat(8);

function loadClient(fetch, inlineRoot, { summary, viewport } = {}) {
  let definition;
  const slots = new Map();
  const definitions = [];
  const states = [];
  const portals = [];
  let effects;
  let targets;
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: 'test-fragment',
    useMemo: (select) => select(),
    useRef: () => ({ current: { closest: () => inlineRoot } }),
    useState: (initial) => Array.isArray(initial)
      ? [targets ?? initial, (value) => { targets = typeof value === 'function' ? value(targets ?? initial) : value; }]
      : [initial?.status === 'idle' ? summary ?? initial : initial, (value) => states.push(value)],
    useEffect: (effect) => effects.push(effect),
  };
  const reactDom = inlineRoot === undefined ? {} : {
    createPortal: (element, target) => {
      portals.push(target);
      return element;
    },
  };
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: (module) => { definition = module; } } },
    document: { baseURI: 'http://127.0.0.1/', querySelector: () => ({}) },
    URL, AbortController, setTimeout, clearTimeout, console, fetch,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
  });
  definition.factory((name) => name === 'react' ? react : reactDom).apply({
    slots: {
      inject: (_name, register) => register(),
      register: ({ name }, component) => slots.set(name, component),
    },
    uiConversation: { events: { register: (definition) => definitions.push(definition) } },
  });

  function mount(name, props) {
    assert.ok(slots.has(name), `missing ${name} contribution`);
    effects = [];
    function render(element) {
      if (Array.isArray(element)) return element.map(render);
      if (typeof element?.type === 'function') return render(element.type(element.props));
      if (typeof element?.type === 'string') {
        if (viewport && element.props?.['data-think-summary'] === 'inline' && element.props.ref) {
          element.props.ref.current = viewport;
        }
        return { ...element, children: element.children.map(render) };
      }
      return element;
    }
    const view = render(slots.get(name)(props));
    const disposers = effects.map((effect) => effect());
    return { view, dispose: () => disposers.forEach((dispose) => dispose?.()) };
  }
  return { slots, states, portals, definitions, mount };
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

test('a completed reasoning block is summarized in the unopened native row before any answer text', async () => {
  const requests = [];
  const step = assistant(1, finished, 'running');
  const control = {};
  const root = { querySelectorAll: (selector) => selector.includes('assistant-step') ? [seat] : [] };
  const seat = {
    closest: () => root,
    dataset: { chatNodeKey: step.key },
    querySelectorAll: () => [{ querySelector: () => control }],
  };
  const client = loadClient(async (url, options) => {
    requests.push({ path: new URL(url).pathname, body: JSON.parse(options.body) });
    return { ok: true, json: async () => ({ bullets: ['已验证结果。'] }) };
  }, root);
  assert.deepEqual([...client.slots.keys()], [DOCK]);
  assert.equal(client.definitions.length, 1);
  const definition = client.definitions[0];
  const event = { type: 'assistant/live-chunk', data: {
    turn: 2, step: 1, chunk: { type: 'block-end', index: 0, block: { type: 'reasoning', text: finished } },
  } };
  const match = definition.match(event);
  assert.ok(match);
  assert.equal(definition.match({ ...event, data: { ...event.data, chunk: { type: 'reasoning-delta', text: finished } } }), null);
  const start = { type: 'step/start', data: { turn: 2, step: 1 } };
  const replay = [{ ...definition.match(start), event: start }, { ...match, event }];
  const state = definition.update({ state: definition.start({}, replay[0]) }, replay[1]);
  const locationData = definition.buildLocationData({ matches: replay, state }, 'step');
  assert.equal(locationData.turn, 2);
  assert.equal(locationData.step, 1);
  assert.ok(locationData.value.has(finished));
  const retry = { type: 'llm/retry', data: start.data };
  assert.equal(definition.update({ state }, { ...definition.match(retry), event: retry }).size, 0);
  let completed;
  step.location = { kind: 'step', step: { data: { get: (name) => name === locationData.key ? completed : undefined } } };

  const props = slotProps({ running: true, steps: [step] });
  const observe = client.mount(DOCK, props);
  const pending = client.mount(DOCK, props);
  await new Promise(setImmediate);
  assert.deepEqual(requests, []);
  pending.dispose();
  completed = locationData.value;
  const inline = client.mount(DOCK, props);
  await new Promise(setImmediate);
  assert.ok(client.portals.includes(control));
  assert.deepEqual(requests, [{
    path: '/dsh-think-summary/summarize',
    body: { text: finished, sessionId: 'test-session' },
  }]);
  assert.ok(client.states.some((value) => value.status === 'ok' && value.bullets[0] === '已验证结果。'));
  inline.dispose();
  observe.dispose();
});

test('scrolls only overflowing inline summaries after 300 ms and resets on leave or click', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const step = assistant(1, finished, 'settled');
  const control = new EventTarget();
  const root = { querySelectorAll: (selector) => selector.includes('assistant-step') ? [seat] : [] };
  const seat = {
    closest: () => root,
    dataset: { chatNodeKey: step.key },
    querySelectorAll: () => [{ querySelector: () => control }],
  };
  const cancel = t.mock.fn();
  const label = { scrollWidth: 100, animate: t.mock.fn(() => ({ cancel })) };
  const viewport = { clientWidth: 100, firstElementChild: label, closest: () => control, dataset: {} };
  const client = loadClient(async () => ({ ok: true, json: async () => ({ bullets: ['Verified.'] }) }), root, {
    summary: { status: 'ok', bullets: ['Verified.'], text: finished }, viewport,
  });
  const props = slotProps({ steps: [step] });
  const observe = client.mount(DOCK, props);
  const preview = client.mount(DOCK, props);
  const enter = () => control.dispatchEvent(new Event('pointerenter'));
  const leave = () => control.dispatchEvent(new Event('pointerleave'));

  enter();
  t.mock.timers.tick(300);
  assert.equal(label.animate.mock.callCount(), 0, 'a label that fits remains still');
  leave();

  label.scrollWidth = 250;
  enter();
  t.mock.timers.tick(299);
  assert.equal(label.animate.mock.callCount(), 0, 'waiting less than 300 ms keeps the ellipsis');
  leave();
  t.mock.timers.tick(1);
  assert.equal(label.animate.mock.callCount(), 0, 'leaving early cancels the pending scroll');

  enter();
  t.mock.timers.tick(300);
  assert.equal(label.animate.mock.callCount(), 1, 'hovering for 300 ms starts the scroll');
  const [frames, options] = label.animate.mock.calls[0].arguments;
  assert.equal(frames.at(-1).transform, 'translateX(-150px)');
  assert.equal(options.fill, 'forwards', 'the trailing text stays visible while hovered');
  leave();
  assert.equal(cancel.mock.callCount(), 1);

  enter();
  t.mock.timers.tick(300);
  assert.ok(control.dispatchEvent(new Event('click', { cancelable: true })));
  assert.equal(cancel.mock.callCount(), 2, 'clicking resets the animation without canceling the click');

  enter();
  preview.dispose();
  t.mock.timers.tick(300);
  assert.equal(label.animate.mock.callCount(), 2, 'unmount cancels the pending scroll');
  observe.dispose();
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
