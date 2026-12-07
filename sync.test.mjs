import test from 'node:test';
import assert from 'node:assert/strict';
import * as inv from '../js/inventory.js';
import { runTransaction } from '../js/sync.js';

// Fake server with compare-and-swap, like save_inventory() in supabase/setup.sql.
function fakeServer(initial) {
  const db = { state: initial, version: 0 };
  return {
    db,
    async save(expected, next) {
      if (expected !== db.version) return null;
      db.state = JSON.parse(JSON.stringify(next)); db.version += 1; return db.version;
    },
  };
}

function seed() {
  let s = inv.emptyState();
  s = inv.saveItem(s, { name: 'A', type: 'individual', quantity: 4 });
  const A = s.items[0];
  s = inv.saveItem(s, { name: 'H', type: 'hamper', quantity: 0, components: [{ itemId: A.id, qty: 2 }] });
  return { s, A, H: s.items[1] };
}

test('two people assembling at once cannot oversell components', async () => {
  const { s, A, H } = seed();
  const server = fakeServer(s);
  // Both devices loaded version 0 with A = 4 (enough for 2 hampers each, on paper).
  const dev1 = { state: s, version: 0 };
  const dev2 = { state: s, version: 0 };
  const tx = (dev) => runTransaction({
    current: () => dev,
    compute: (st) => inv.assembleHampers(st, H.id, 2),
    save: (v, n) => server.save(v, n),
    reload: async () => { dev.state = server.db.state; dev.version = server.db.version; },
  });
  const r1 = await tx(dev1);
  assert.equal(r1.attempts, 1);
  await assert.rejects(tx(dev2), /Not enough stock/); // retried against fresh data, correctly refused
  assert.equal(inv.getItem(server.db.state, A.id).quantity, 0);
  assert.equal(inv.getItem(server.db.state, H.id).quantity, 2);
  assert.equal(server.db.version, 1);
});

test('conflict retry applies change on top of the other save', async () => {
  const { s, A } = seed();
  const server = fakeServer(s);
  const dev1 = { state: s, version: 0 };
  const dev2 = { state: s, version: 0 };
  const mk = (dev, n) => runTransaction({
    current: () => dev, compute: (st) => inv.adjustStock(st, A.id, { mode: 'add', amount: n }),
    save: (v, x) => server.save(v, x), reload: async () => { dev.state = server.db.state; dev.version = server.db.version; },
  });
  await mk(dev1, 3);
  const r = await mk(dev2, 5);
  assert.equal(r.attempts, 2);
  assert.equal(inv.getItem(server.db.state, A.id).quantity, 12); // 4 + 3 + 5, nothing lost
});

test('network failure changes nothing', async () => {
  const { s, A } = seed();
  const dev = { state: s, version: 0 };
  await assert.rejects(runTransaction({
    current: () => dev, compute: (st) => inv.adjustStock(st, A.id, { mode: 'add', amount: 1 }),
    save: async () => { throw new Error('offline'); }, reload: async () => {},
  }), /offline/);
  assert.equal(inv.getItem(dev.state, A.id).quantity, 4);
});
