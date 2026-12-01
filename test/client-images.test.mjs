import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

// Exercise the published client through the same module-factory and chat-slot
// boundaries DSH uses. Only React's element construction and hooks are stubbed.
const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
function assistantStep() {
  let definition;
  let renderer;
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: (module) => { definition = module; } } },
    console,
  });
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children: children.flat() }),
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    Fragment: Symbol('Fragment'),
  };
  definition.factory((name) => name === 'react' ? react : {}).apply({ slots: {
    inject: (_name, register) => register(),
    register: (options, component) => { if (options.key === 'assistant-step') renderer = component; },
  } });
  return (props) => {
    const entry = renderer(props);
    return entry.type(entry.props);
  };
}

const blocks = [
  { kind: 'image', attachment: 'first' },
  { kind: 'image', attachment: 'second' },
  { kind: 'text', text: 'caption' },
  { kind: 'image', attachment: 'third' },
];
const node = { data: { blocks, status: 'settled' } };

// The official rc.3 MessageImages slot adapter uses this gallery factory
// with the attachment references, authorized loader and alignment intact.
test('rc.3 displays grouped assistant images through the stock gallery', () => {
  const loadImage = () => {};
  const renderFactorySlot = (name, props) => {
    assert.equal(name, 'conversation.images.content');
    assert.equal(props.loadImage, loadImage);
    assert.equal(props.align, 'start');
    return `gallery:${Array.from(props.images, (image) => image.attachment).join(',')}`;
  };
  const render = assistantStep();
  const view = render({ node, groupPart: 'response', loadImage, renderFactorySlot });
  assert.deepEqual(view.children.map((entry) => [...entry.children]), [
    ['gallery:first,second'], ['caption'], ['gallery:third'],
  ]);
  assert.equal(render({ node, groupPart: 'reasoning', loadImage, renderFactorySlot }), null);
});

test('legacy chat image renderers still receive the same image groups', () => {
  const renderMessageImages = (props) => Array.from(props.images, (image) => image.attachment).join(',');
  const view = assistantStep()({ node, renderMessageImages });
  assert.deepEqual(view.children.map((entry) => [...entry.children]), [['first,second'], ['caption'], ['third']]);
});
