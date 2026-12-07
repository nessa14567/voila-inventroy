// Run with: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import * as inv from '../js/inventory.js';

function setup() {
  let s = inv.emptyState();
  s = inv.saveItem(s, { name: 'A', type: 'individual', quantity: 5, tags: 'clip, hair' });
  s = inv.saveItem(s, { name: 'B', type: 'individual', quantity: 10 });
  const A = s.items.find((i) => i.name === 'A');
  const B = s.items.find((i) => i.name === 'B');
  s = inv.saveItem(s, { name: 'Festive Muse', type: 'hamper', quantity: 0, components: [{ itemId: A.id, qty: 2 }, { itemId: B.id, qty: 1 }] });
  const H = s.items.find((i) => i.name === 'Festive Muse');
  return { s, A, B, H };
}
const qty = (s, id) => inv.getItem(s, id).quantity;

test('max buildable matches spec example', () => {
  const { s, H, A } = setup();
  const r = inv.maxBuildable(s, H.id);
  assert.equal(r.max, 2);
  assert.deepEqual(r.limiting, [A.id]);
});

test('assemble deducts components and adds hamper stock', () => {
  const { s, A, B, H } = setup();
  const s2 = inv.assembleHampers(s, H.id, 2);
  assert.equal(qty(s2, A.id), 1);
  assert.equal(qty(s2, B.id), 8);
  assert.equal(qty(s2, H.id), 2);
  assert.equal(qty(s, A.id), 5, 'original state untouched');
});

test('assemble beyond stock fails atomically', () => {
  const { s, A, B, H } = setup();
  assert.throws(() => inv.assembleHampers(s, H.id, 3), /Not enough stock/);
  assert.equal(qty(s, A.id), 5);
  assert.equal(qty(s, B.id), 10);
});

test('invalid amounts rejected', () => {
  const { s, H } = setup();
  for (const bad of [0, -1, 1.5, '', 'abc', NaN, Infinity, '2e1', null, undefined]) {
    assert.throws(() => inv.assembleHampers(s, H.id, bad), inv.InventoryError, String(bad));
  }
});

test('dispatch from stock and on demand', () => {
  const { s, A, B, H } = setup();
  assert.throws(() => inv.dispatchHampers(s, H.id, 1, 'stock'), /Only 0/);
  const s2 = inv.assembleHampers(s, H.id, 1);
  const s3 = inv.dispatchHampers(s2, H.id, 1, 'stock');
  assert.equal(qty(s3, H.id), 0);
  assert.equal(qty(s3, A.id), 3);
  const s4 = inv.dispatchHampers(s, H.id, 2, 'onDemand');
  assert.equal(qty(s4, A.id), 1);
  assert.equal(qty(s4, B.id), 8);
  assert.equal(qty(s4, H.id), 0);
  assert.throws(() => inv.dispatchHampers(s4, H.id, 1, 'onDemand'), /Not enough/);
});

test('negative allowed only when enabled', () => {
  let { s, A, H } = setup();
  s = inv.updateSettings(s, { defaultLowStock: 5, allowNegativeStock: true });
  const s2 = inv.assembleHampers(s, H.id, 3);
  assert.equal(qty(s2, A.id), -1);
});

test('cycles prevented', () => {
  let { s, H, A } = setup();
  s = inv.saveItem(s, { name: 'Outer', type: 'hamper', quantity: 0, components: [{ itemId: H.id, qty: 1 }] });
  const O = s.items.find((i) => i.name === 'Outer');
  assert.throws(() => inv.saveItem(s, { ...inv.getItem(s, H.id), components: [{ itemId: A.id, qty: 1 }, { itemId: O.id, qty: 1 }] }), /loop/);
  assert.throws(() => inv.saveItem(s, { ...inv.getItem(s, H.id), components: [{ itemId: H.id, qty: 1 }] }), /itself/);
  const eligible = inv.eligibleComponents(s, H.id).map((i) => i.name);
  assert.ok(!eligible.includes('Outer') && !eligible.includes('Festive Muse'));
  // Nested build uses hamper stock
  assert.equal(inv.maxBuildable(s, O.id).max, 0);
});

test('duplicate components merged, duplicate names rejected', () => {
  const { s, A } = setup();
  const s2 = inv.saveItem(s, { name: 'Dup', type: 'hamper', quantity: 0, components: [{ itemId: A.id, qty: 1 }, { itemId: A.id, qty: 2 }] });
  assert.deepEqual(inv.getItem(s2, s2.items.at(-1).id).components, [{ itemId: A.id, qty: 3 }]);
  assert.throws(() => inv.saveItem(s, { name: '  a ', type: 'individual', quantity: 1 }), /already exists/);
  assert.throws(() => inv.saveItem(s, { name: '   ', type: 'individual', quantity: 1 }), /required/);
});

test('delete component guarded, detach works, no NaN', () => {
  const { s, A, H } = setup();
  assert.throws(() => inv.deleteItem(s, A.id), (e) => e.details.usedBy.includes('Festive Muse'));
  const s2 = inv.deleteItem(s, A.id, { detach: true });
  assert.equal(inv.getItem(s2, A.id), null);
  assert.equal(inv.getItem(s2, H.id).components.length, 1);
  const m = inv.maxBuildable(s2, H.id).max;
  assert.equal(m, 10);
  assert.ok(!Number.isNaN(m));
});

test('disassemble and adjust', () => {
  const { s, A, H } = setup();
  const s2 = inv.disassembleHampers(inv.assembleHampers(s, H.id, 2), H.id, 1);
  assert.equal(qty(s2, H.id), 1);
  assert.equal(qty(s2, A.id), 3);
  assert.throws(() => inv.adjustStock(s, A.id, { mode: 'remove', amount: 6 }), /Not enough/);
  assert.equal(qty(inv.adjustStock(s, A.id, { mode: 'add', amount: '7' }), A.id), 12);
  assert.equal(qty(inv.adjustStock(s, A.id, { mode: 'set', amount: 0 }), A.id), 0);
});

test('search', () => {
  const { s } = setup();
  const names = (q, o) => inv.searchItems(s, q, o).map((r) => r.item.name);
  assert.deepEqual(names('A'), ['A', 'Festive Muse']); // exact first, then hamper containing A
  assert.deepEqual(names('a'), names('A'));
  assert.equal(names('').length, 3);
  assert.deepEqual(names('zzz'), []);
  assert.deepEqual(names('hamper'), ['Festive Muse']);
  assert.deepEqual(names('fest'), ['Festive Muse']);
  assert.deepEqual(names('clip'), ['A']);
  for (const q of ['(', '[*', '.*', '\\', '$^', '"', '<script>']) assert.doesNotThrow(() => names(q));
  assert.deepEqual(names('', { type: 'hamper' }), ['Festive Muse']);
  assert.deepEqual(names('  FESTIVE   muse '), ['Festive Muse']);
  let s2 = inv.saveItem(s, { name: 'Voilà Card', type: 'supply', quantity: 3 });
  assert.deepEqual(inv.searchItems(s2, 'voila').map((r) => r.item.name), ['Voilà Card']);
  const seg = inv.highlightSegments('Voilà Card', 'voila');
  assert.deepEqual(seg, [{ text: 'Voilà', match: true }, { text: ' Card', match: false }]);
});

test('import/export round trip and validation', () => {
  const { s } = setup();
  const json = JSON.parse(JSON.stringify(inv.exportPayload(s)));
  const { state } = inv.importState(inv.emptyState(), json, 'replace');
  assert.equal(state.items.length, 3);
  assert.throws(() => inv.importState(s, { foo: 1 }, 'replace'), /Import cancelled/);
  assert.throws(() => inv.importState(s, null), /Import cancelled/);
  const bad = structuredClone(json);
  bad.items[0].quantity = 'lots';
  assert.throws(() => inv.importState(s, bad), /Import cancelled/);
  const cyc = structuredClone(json);
  const h = cyc.items.find((i) => i.type === 'hamper');
  h.components.push({ itemId: h.id, qty: 1 });
  assert.throws(() => inv.importState(s, cyc), /itself/);
  // merge by name keeps single copy
  const merged = inv.importState(s, json, 'merge').state;
  assert.equal(merged.items.length, 3);
});

test('corrupt stored data repaired gracefully', () => {
  const { state, errors } = inv.normalizeState({ items: [{ name: 'X', type: 'weird', quantity: 'NaN' }, 42, { name: '' }] });
  assert.equal(state.items.length, 1);
  assert.equal(state.items[0].quantity, 0);
  assert.equal(state.items[0].type, 'individual');
  assert.ok(errors.length >= 3);
  assert.doesNotThrow(() => inv.normalizeState('garbage'));
});

test('editing other fields never overwrites stock changed meanwhile', () => {
  const { s, A, H } = setup();
  const formSnapshot = inv.getItem(s, A.id);
  const meanwhile = inv.assembleHampers(s, H.id, 1); // A: 5 -> 3 by a teammate
  const edited = inv.saveItem(meanwhile, { ...formSnapshot, name: 'Clip A', quantity: undefined });
  assert.equal(inv.getItem(edited, A.id).quantity, 3);
  assert.equal(inv.getItem(edited, A.id).name, 'Clip A');
});
