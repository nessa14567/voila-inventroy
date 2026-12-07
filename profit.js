// Voilà Inventory — quick profit calculator. Pure functions: reads state, never changes it.

export const MAX_MONEY = 100_000_000; // ₹10 crore ceiling for any single price/cost

/** Decimal-safe rounding to 2 places. Returns 0 for any non-finite input. */
export function round2(num) {
  if (!Number.isFinite(num)) return 0;
  const r = Math.round((Math.abs(num) + Number.EPSILON) * 100) / 100;
  return num < 0 ? -r : r;
}

/** Always two decimals, never "-0.00", never NaN. */
export function fmt2(num) {
  const r = round2(num);
  return (Object.is(r, -0) || r === 0 ? 0 : r).toFixed(2);
}

/**
 * Parse a money-like input. Returns a finite number ≥ 0 (rounded to 2 dp), or null when blank/invalid.
 * Accepts "1,499", "₹ 999.5", 250. Rejects "abc", "1e5", negatives, NaN, Infinity.
 */
export function parseMoney(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 && value <= MAX_MONEY ? round2(value) : null;
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[₹,\s]/g, '').replace(/^rs\.?/i, '');
  if (!/^\d+(\.\d+)?$|^\.\d+$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) && n <= MAX_MONEY ? round2(n) : null;
}

/** Saved cost fields → safe number (0 if missing/invalid). */
export const safeCost = (v) => parseMoney(v) ?? 0;

/**
 * Unit cost of any item. Individual/supply: its costPrice. Hamper: Σ(component unit cost × qty)
 * + packagingCost + assemblyCost. Nested hampers resolve recursively; loops and missing items count as 0.
 * Returns { cost, lines, missing } where lines explain the breakdown.
 */
export function resolveItemCost(state, itemOrId, _seen = new Set()) {
  const items = Array.isArray(state?.items) ? state.items : [];
  const item = typeof itemOrId === 'string' ? items.find((i) => i.id === itemOrId) : itemOrId;
  if (!item) return { cost: 0, lines: [], missing: 0 };
  if (item.type !== 'hamper') return { cost: safeCost(item.costPrice), lines: [], missing: 0 };
  if (_seen.has(item.id)) return { cost: 0, lines: [], missing: 0 };
  const seen = new Set(_seen).add(item.id);
  const lines = [];
  let total = 0;
  let missing = 0;
  for (const c of Array.isArray(item.components) ? item.components : []) {
    const qty = Number.isInteger(c?.qty) && c.qty > 0 ? c.qty : 0;
    const comp = items.find((i) => i.id === c?.itemId);
    if (!comp || !qty) { missing += 1; continue; }
    const unitCost = resolveItemCost(state, comp, seen).cost;
    const lineTotal = round2(unitCost * qty);
    total += lineTotal;
    lines.push({ itemId: comp.id, name: comp.name, qty, unitCost, lineTotal, noCost: unitCost === 0 });
  }
  const packaging = safeCost(item.packagingCost);
  const assembly = safeCost(item.assemblyCost);
  if (packaging) lines.push({ name: 'Packaging', qty: 1, unitCost: packaging, lineTotal: packaging, extra: true });
  if (assembly) lines.push({ name: 'Assembly / labour', qty: 1, unitCost: assembly, lineTotal: assembly, extra: true });
  return { cost: round2(total + packaging + assembly), lines, missing };
}

export const BASIS = Object.freeze({
  margin: { label: 'Profit margin', formula: 'profit ÷ selling price × 100' },
  markup: { label: 'Markup', formula: 'profit ÷ cost × 100' },
});

/**
 * Main calculator. Never returns NaN/Infinity.
 * input: { sellingPrice, overrideCost?, basis: 'margin'|'markup' }
 * Returns { status: 'empty'|'ok'|'invalid', baseCost, effectiveCost, usingOverride, sellingPrice,
 *           profitValue, percent (number|null), percentNote, isLoss, basis, lines, missing }
 */
export function calculateItemProfit(state, itemOrId, { sellingPrice, overrideCost, basis = 'margin' } = {}) {
  const useBasis = BASIS[basis] ? basis : 'margin';
  const { cost: baseCost, lines, missing } = resolveItemCost(state, itemOrId);
  const overrideBlank = overrideCost === undefined || overrideCost === null || String(overrideCost).trim() === '';
  const override = overrideBlank ? null : parseMoney(overrideCost);
  const effectiveCost = override ?? baseCost;
  const base = {
    basis: useBasis, baseCost, effectiveCost, usingOverride: override !== null,
    overrideInvalid: !overrideBlank && override === null, lines, missing,
    sellingPrice: null, profitValue: null, percent: null, percentNote: '', isLoss: false,
  };
  const spBlank = sellingPrice === undefined || sellingPrice === null || String(sellingPrice).trim() === '';
  if (spBlank) return { ...base, status: 'empty' };
  const sp = parseMoney(sellingPrice);
  if (sp === null) return { ...base, status: 'invalid' };

  const profitValue = round2(sp - effectiveCost);
  const denominator = useBasis === 'markup' ? effectiveCost : sp;
  let percent = null;
  let percentNote = '';
  if (denominator === 0) {
    percentNote = useBasis === 'markup' ? 'N/A — cost is 0, so markup cannot be calculated.' : 'N/A — selling price is 0.';
  } else {
    const pct = ((sp - effectiveCost) / denominator) * 100;
    percent = Number.isFinite(pct) ? round2(pct) : null;
    if (percent === null) percentNote = 'N/A';
  }
  return { ...base, status: 'ok', sellingPrice: sp, profitValue, percent, percentNote, isLoss: profitValue < 0 };
}
