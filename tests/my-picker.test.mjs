import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// The picker's drawn order only needs the herdr data; elements and inputs stay stubs.
const hooks = registerHooks({ resolve(name, ctx, next) {
  const herdr = {
    'gpui-kit': 'View,div,svg',
    'gpui-base': 'v_flex,h_flex,InputState,Input',
    'herdr': 'agents,spaces,terminals,run,hc,theme,settings,props,closeOverlay,openOverlay,shared,setShared',
  }[name];
  if (herdr) return { shortCircuit: true, url: `data:text/javascript,export const {${herdr}} = globalThis.pickerStubs` };
  return next(name, ctx);
} });
globalThis.pickerStubs = {
  View: class {}, div: () => null, svg: () => null, v_flex: () => null, h_flex: () => null,
  InputState: { new: () => ({ on() {}, focus() {}, blur() {}, value: () => '', set_value() {} }) },
  Input: { new: () => null },
  hc: async () => ({ code: 1 }),
  agents: () => globalThis.pickerData.agents,
  spaces: () => globalThis.pickerData.spaces,
  terminals: () => [],
  theme: () => ({}), settings: () => ({ zoom: 1 }), props: () => ({}),
  run() {}, closeOverlay() {}, openOverlay() {}, shared: () => undefined, setShared() {},
};
const { default: Picker } = await import('../mods/my-picker/main.js');
hooks.deregister();

const picker = () => Object.assign(Object.create(Picker.prototype), { filter: '', machines: [], showEarlier: false });

const tab = (id, name, status) => ({ id, name, status, active: false });
function space(id, name, status, tabs) {
  return { id, name, status, tabs, active: false, index: Number(id.slice(1)) };
}

test('spaces that need you come first, then finished, then working', () => {
  globalThis.pickerData = {
    agents: [],
    spaces: [
      space('s1', 'busy', 'working', [tab('t1', 'one', 'working')]),
      space('s2', 'free', null, [tab('t2', 'two', null)]),
      space('s3', 'waiting', 'done', [tab('t3', 'three', 'done')]),
      space('s4', 'stuck', 'blocked', [tab('t4', 'four', 'blocked')]),
    ],
  };
  assert.deepEqual(picker().rows().filter(r => r.kind === 'head').map(r => r.w.name),
    ['stuck', 'waiting', 'busy']);
});

test('tabs inside a space follow the same order, keeping ties in tab order', () => {
  globalThis.pickerData = {
    agents: [],
    spaces: [space('s1', 'one', 'done', [
      tab('t1', 'working first', 'working'),
      tab('t2', 'finished a', 'done'),
      tab('t3', 'quiet', null),
      tab('t4', 'finished b', 'done'),
    ])],
  };
  assert.deepEqual(picker().rows().filter(r => r.kind === 'ctx').map(r => r.ctx.name),
    ['finished a', 'finished b', 'working first', 'quiet']);
});

test('with a filter, only matching rows remain and the order holds', () => {
  globalThis.pickerData = {
    agents: [],
    spaces: [
      space('s1', 'alpha', 'working', [tab('t1', 'alpha work', 'working')]),
      space('s2', 'beta', 'done', [tab('t2', 'beta done', 'done')]),
    ],
  };
  const p = picker();
  p.filter = 'beta';
  assert.deepEqual(p.rows().filter(r => r.kind === 'ctx').map(r => r.ctx.name), ['beta done']);
  p.filter = 'alph';
  assert.deepEqual(p.rows().filter(r => r.kind === 'ctx').map(r => r.ctx.name), ['alpha work']);
});
