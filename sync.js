// Safe saving for a shared team inventory.
// Every change is computed from the latest saved data and saved only if nobody else saved in between
// (compare-and-swap on a version number). If someone did, we reload and recompute, so stock rules are
// always checked against the real, current numbers. A failed rule or a failed save changes nothing.

export const MAX_ATTEMPTS = 4;

/**
 * @param {object} o
 * @param {() => {state: object, version: number}} o.current   latest known state + version
 * @param {(state: object) => object} o.compute               pure change; throws to cancel
 * @param {(version: number, next: object) => Promise<number|null>} o.save   new version, or null on conflict
 * @param {() => Promise<void>} o.reload                       refresh `current()` from the server
 * @returns {Promise<{state: object, version: number, attempts: number}>}
 */
export async function runTransaction({ current, compute, save, reload, maxAttempts = MAX_ATTEMPTS }) {
  for (let attempt = 1; ; attempt++) {
    const { state, version } = current();
    const next = compute(state); // InventoryError propagates: nothing saved
    const newVersion = await save(version, next); // network errors propagate: nothing saved
    if (Number.isFinite(newVersion)) return { state: next, version: newVersion, attempts: attempt };
    if (attempt >= maxAttempts) {
      throw new Error('Several people are saving at once. Nothing was changed. Please try again.');
    }
    await reload();
  }
}
