import test from 'node:test';
import assert from 'node:assert/strict';
import * as inv from '../js/inventory.js';
import { calculateItemProfit, resolveItemCost, round2, fmt2, parseMoney } from '../js/profit.js';

function setup() {
  let s = inv.emptyState();
  s = inv.saveItem(s, { name: 'A', type: 'individual', quantity: 5, costPrice: '40' });
  s = inv.saveItem(s, { name: 'B', type: 'individual', quantity: 10, costPrice: 25.5 });
  s = inv.saveItem(s, { name: 'NoCost', type: 'individual', quantity: 3 });
  const id = (n) => s.items.find((i) => i.name === n).id;
  s = inv.saveItem(s, { name: 'H', type: 'hamper', quantity: 0, packagingCost: '50', assemblyCost: '',
    components: [{ itemId: id('A'), qty: 2 }, { itemId: id('B'), qty: 1 }, { itemId: id('NoCost'), qty: 1 }] });
  return { s, id: (n) => s.items.find((i) => i.name === n).id };
}

test('rounding helpers', () => {
  assert.equal(round2(1.005), 1.01);
  assert.equal(round2(-3.5), -3.5);
  assert.equal(round2(NaN), 0);
  assert.equal(fmt2(15), '15.00');
  assert.equal(fmt2(-0.001), '0.00');
  assert.equal(fmt2(-3.5), '-3.50');
  assert.equal(parseMoney('₹ 1,499.50'), 1499.5);
  for (const bad of ['abc', '-5', '1e5', 'NaN', 'Infinity', {}, -1, NaN]) assert.equal(parseMoney(bad), null, String(bad));
});

test('individual item profit, margin and markup', () => {
  const { s, id } = setup();
  const m = calculateItemProfit(s, id('A'), { sellingPrice: '60', basis: 'margin' });
  assert.equal(m.profitValue, 20);
  assert.equal(m.percent, 33.33);
  const k = calculateItemProfit(s, id('A'), { sellingPrice: '60', basis: 'markup' });
  assert.equal(k.percent, 50);
  const loss = calculateItemProfit(s, id('A'), { sellingPrice: '36.5' });
  assert.equal(loss.profitValue, -3.5);
  assert.equal(loss.isLoss, true);
});

test('empty / invalid selling price is neutral', () => {
  const { s, id } = setup();
  for (const sp of ['', '   ', undefined, null]) assert.equal(calculateItemProfit(s, id('A'), { sellingPrice: sp }).status, 'empty');
  const r = calculateItemProfit(s, id('A'), { sellingPrice: 'abc' });
  assert.equal(r.status, 'invalid');
  assert.equal(r.profitValue, null);
});

test('zero denominators give N/A, never NaN/Infinity', () => {
  const { s, id } = setup();
  const r = calculateItemProfit(s, id('NoCost'), { sellingPrice: '100', basis: 'markup' });
  assert.equal(r.percent, null);
  assert.match(r.percentNote, /N\/A/);
  assert.equal(r.profitValue, 100);
  const z = calculateItemProfit(s, id('A'), { sellingPrice: '0', basis: 'margin' });
  assert.equal(z.percent, null);
  assert.equal(z.profitValue, -40);
});

test('override cost does not mutate state', () => {
  const { s, id } = setup();
  const before = JSON.stringify(s);
  const r = calculateItemProfit(s, id('A'), { sellingPrice: 100, overrideCost: '30' });
  assert.equal(r.effectiveCost, 30);
  assert.equal(r.usingOverride, true);
  assert.equal(JSON.stringify(s), before);
  assert.equal(calculateItemProfit(s, id('A'), { sellingPrice: 100, overrideCost: 'x' }).overrideInvalid, true);
});

test('hamper cost from components + packaging, safe with deletions', () => {
  const { s, id } = setup();
  const c = resolveItemCost(s, id('H'));
  assert.equal(c.cost, 40 * 2 + 25.5 + 0 + 50); // 155.5
  const r = calculateItemProfit(s, id('H'), { sellingPrice: '999', basis: 'margin' });
  assert.equal(r.profitValue, 843.5);
  assert.equal(r.percent, 84.43);
  const s2 = inv.deleteItem(s, id('A'), { detach: true });
  assert.equal(resolveItemCost(s2, id('H')).cost, 75.5);
  // dangling reference in raw data
  const raw = structuredClone(s);
  raw.items.find((i) => i.name === 'H').components.push({ itemId: 'gone', qty: 2 });
  const d = resolveItemCost(raw, id('H'));
  assert.equal(d.cost, 155.5);
  assert.equal(d.missing, 1);
  assert.equal(calculateItemProfit(s, 'does-not-exist', { sellingPrice: 10 }).profitValue, 10);
});

test('nested hamper cost and saveCost', () => {
  let { s, id } = setup();
  s = inv.saveItem(s, { name: 'Outer', type: 'hamper', quantity: 0, assemblyCost: 20, components: [{ itemId: id('H'), qty: 2 }] });
  assert.equal(resolveItemCost(s, s.items.at(-1).id).cost, 155.5 * 2 + 20);
  const s2 = inv.saveCost(s, id('NoCost'), 'costPrice', '12.345');
  assert.equal(inv.getItem(s2, id('NoCost')).costPrice, 12.35);
  assert.equal(inv.getItem(s2, id('NoCost')).quantity, 3);
  assert.throws(() => inv.saveCost(s, id('NoCost'), 'costPrice', '-1'));
  assert.throws(() => inv.saveCost(s, id('H'), 'costPrice', '1'));
});

test('cost fields survive export/import', () => {
  const { s, id } = setup();
  const { state } = inv.importState(inv.emptyState(), JSON.parse(JSON.stringify(inv.exportPayload(s))));
  assert.equal(inv.getItem(state, id('A')).costPrice, 40);
  assert.equal(inv.getItem(state, id('H')).packagingCost, 50);
  const bad = inv.exportPayload(s); bad.items[0].costPrice = 'lots';
  const r = inv.normalizeState(JSON.parse(JSON.stringify(bad)));
  assert.equal(r.state.items[0].costPrice, 0);
});
