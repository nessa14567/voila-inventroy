// Voilà Inventory — core logic.
// Pure functions only: no DOM, no storage. Every operation takes the current
// state and returns a NEW state, or throws InventoryError and leaves the input
// untouched. That is what makes every stock change atomic.

import { parseMoney } from './profit.js';

export const SCHEMA_VERSION = 1;
export const APP_ID = 'voila-inventory';
export const MAX_QTY = 1_000_000_000;
export const MAX_LOG = 1000;

export const ITEM_TYPES = Object.freeze({
  individual: 'Individual item',
  hamper: 'Hamper',
  supply: 'Supply / Other',
});

export const FULFILLMENT_MODES = Object.freeze({
  stock: 'From assembled hamper stock',
  onDemand: 'Build on demand from components',
});

export const LIMITS = Object.freeze({
  name: 120, sku: 60, notes: 2000, tag: 40, tags: 20, components: 100, imageChars: 3_000_000,
});

export class InventoryError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'InventoryError';
    this.details = details;
  }
}

// ---------------------------------------------------------------- helpers

export function normalizeWhitespace(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export function createId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

const nowIso = () => new Date().toISOString();

/** Strict integer parsing. Rejects '', '1.5', '1e3', NaN, Infinity, '12abc'. */
export function parseIntStrict(value, { field = 'Quantity', min = 0, max = MAX_QTY } = {}) {
  let n;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && /^[+-]?\d+$/.test(value.trim())) n = Number(value.trim());
  else throw new InventoryError(`${field} must be a whole number.`);
  if (!Number.isFinite(n) || !Number.isInteger(n)) throw new InventoryError(`${field} must be a whole number.`);
  if (n < min) throw new InventoryError(min === 1 ? `${field} must be at least 1.` : `${field} cannot be less than ${min}.`);
  if (n > max) throw new InventoryError(`${field} is too large (maximum ${max.toLocaleString('en-IN')}).`);
  return n;
}

export function normalizeTags(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(',');
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string' && typeof raw !== 'number') continue;
    const tag = normalizeWhitespace(raw).slice(0, LIMITS.tag);
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= LIMITS.tags) break;
  }
  return out;
}

export function isValidImageRef(value) {
  if (typeof value !== 'string' || value === '') return value === '';
  if (value.length > LIMITS.imageChars) return false;
  if (/^data:image\/(png|jpe?g|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(value)) return true;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch { return false; }
}

export function emptyState() {
  const t = nowIso();
  return {
    app: APP_ID,
    schemaVersion: SCHEMA_VERSION,
    items: [],
    log: [],
    settings: { allowNegativeStock: false, defaultLowStock: 5 },
    meta: { createdAt: t, updatedAt: t, lastBackupAt: null },
  };
}

export function getItem(state, id) {
  return state.items.find((i) => i.id === id) || null;
}

export const typeLabel = (type) => ITEM_TYPES[type] || 'Item';

// ------------------------------------------------------- graph / hamper math

/** True if `targetId` is reachable from `startId` by following hamper components. */
function reaches(itemsById, startId, targetId, seen = new Set()) {
  if (startId === targetId) return true;
  if (seen.has(startId)) return false;
  seen.add(startId);
  const node = itemsById.get(startId);
  if (!node || node.type !== 'hamper') return false;
  return node.components.some((c) => reaches(itemsById, c.itemId, targetId, seen));
}

/** Would giving `hamperId` these components create a cycle (incl. self-reference)? */
export function wouldCreateCycle(state, hamperId, componentIds) {
  const byId = new Map(state.items.map((i) => [i.id, i]));
  return componentIds.some((cid) => reaches(byId, cid, hamperId));
}

/** Items that may be added as components of the given hamper (excludes self and anything that would loop). */
export function eligibleComponents(state, hamperId) {
  return state.items.filter((i) => i.id !== hamperId && !(hamperId && wouldCreateCycle(state, hamperId, [i.id])));
}

/** Hampers that directly use `itemId` as a component. */
export function hampersUsing(state, itemId) {
  return state.items.filter((i) => i.type === 'hamper' && i.components.some((c) => c.itemId === itemId));
}

/**
 * Maximum number of hamper units that can be assembled from current component stock.
 * Returns { max, limiting: [itemIds that cap the number] }. Never NaN.
 */
export function maxBuildable(state, hamperOrId) {
  const hamper = typeof hamperOrId === 'string' ? getItem(state, hamperOrId) : hamperOrId;
  if (!hamper || hamper.type !== 'hamper' || !hamper.components.length) return { max: 0, limiting: [] };
  let max = Infinity;
  let limiting = [];
  for (const c of hamper.components) {
    const comp = getItem(state, c.itemId);
    const stock = comp ? Math.max(0, comp.quantity) : 0;
    const qty = c.qty > 0 ? c.qty : 1;
    const possible = Math.floor(stock / qty);
    if (possible < max) { max = possible; limiting = [c.itemId]; }
    else if (possible === max) limiting.push(c.itemId);
  }
  return { max: Number.isFinite(max) ? max : 0, limiting };
}

/** Units of a hamper that can be dispatched right now under a given mode. */
export function dispatchable(state, hamper, mode = hamper.fulfillment) {
  return mode === 'onDemand' ? maxBuildable(state, hamper).max : Math.max(0, hamper.quantity);
}

export function isLowStock(state, item) {
  const threshold = item.lowStockThreshold ?? state.settings.defaultLowStock;
  return item.quantity <= threshold;
}

// ------------------------------------------------------------- validation

function cleanComponents(rawComponents, { selfId, knownIds, errors, label }) {
  const merged = new Map();
  if (rawComponents == null) return [];
  if (!Array.isArray(rawComponents)) { errors.push(`${label}: components must be a list.`); return []; }
  for (const raw of rawComponents) {
    const itemId = typeof raw?.itemId === 'string' ? raw.itemId.trim() : '';
    if (!itemId) { errors.push(`${label}: a component is missing its item.`); continue; }
    if (itemId === selfId) { errors.push(`${label}: a hamper cannot contain itself.`); continue; }
    if (knownIds && !knownIds.has(itemId)) { errors.push(`${label}: a component refers to an item that does not exist.`); continue; }
    let qty;
    try { qty = parseIntStrict(raw.qty, { field: `${label}: component quantity`, min: 1 }); }
    catch (e) { errors.push(e.message); continue; }
    merged.set(itemId, Math.min(MAX_QTY, (merged.get(itemId) || 0) + qty));
  }
  if (merged.size > LIMITS.components) errors.push(`${label}: too many components (maximum ${LIMITS.components}).`);
  return [...merged].map(([itemId, qty]) => ({ itemId, qty }));
}

/**
 * Normalise a whole state object (from storage or an import).
 * Returns { state, errors, warnings }. `errors` are problems that changed or dropped data.
 * The caller decides whether to accept the repaired state (storage) or reject (import).
 */
export function normalizeState(raw) {
  const errors = [];
  const warnings = [];
  const base = emptyState();

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { state: base, errors: ['The data is not a valid inventory file.'], warnings };
  }
  if (raw.app !== undefined && raw.app !== APP_ID) errors.push('This file was not exported from Voilà Inventory.');
  if (typeof raw.schemaVersion === 'number' && raw.schemaVersion > SCHEMA_VERSION) {
    errors.push(`This file uses a newer format (v${raw.schemaVersion}). Update the app before importing it.`);
  }
  if (!Array.isArray(raw.items)) {
    errors.push('The file has no "items" list.');
    return { state: base, errors, warnings };
  }

  const s = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
  base.settings.allowNegativeStock = s.allowNegativeStock === true;
  try { base.settings.defaultLowStock = parseIntStrict(s.defaultLowStock ?? 5, { field: 'Default low-stock level' }); }
  catch { warnings.push('Default low-stock level was invalid and has been reset to 5.'); }

  const m = raw.meta && typeof raw.meta === 'object' ? raw.meta : {};
  const validDate = (d) => typeof d === 'string' && !Number.isNaN(Date.parse(d));
  if (validDate(m.createdAt)) base.meta.createdAt = m.createdAt;
  if (validDate(m.updatedAt)) base.meta.updatedAt = m.updatedAt;
  if (validDate(m.lastBackupAt)) base.meta.lastBackupAt = m.lastBackupAt;

  // Pass 1: ids and names so components can be checked.
  const ids = new Set();
  const names = new Set();
  const staged = [];
  raw.items.forEach((r, index) => {
    const label = `Item ${index + 1}${r && typeof r.name === 'string' ? ` ("${normalizeWhitespace(r.name).slice(0, 40)}")` : ''}`;
    if (!r || typeof r !== 'object') { errors.push(`${label}: not a valid item.`); return; }
    let id = typeof r.id === 'string' ? r.id.trim().slice(0, 100) : '';
    if (!id) { id = createId(); warnings.push(`${label}: had no id, a new one was assigned.`); }
    if (ids.has(id)) { errors.push(`${label}: duplicate id, item skipped.`); return; }
    const name = normalizeWhitespace(r.name).slice(0, LIMITS.name);
    if (!name) { errors.push(`${label}: name is empty, item skipped.`); return; }
    if (names.has(name.toLowerCase())) { errors.push(`${label}: another item already uses the name "${name}", item skipped.`); return; }
    ids.add(id);
    names.add(name.toLowerCase());
    staged.push({ r, id, name, label });
  });

  // Pass 2: full fields.
  for (const { r, id, name, label } of staged) {
    let type = r.type;
    if (!ITEM_TYPES[type]) { errors.push(`${label}: unknown type "${String(type)}", set to Individual item.`); type = 'individual'; }
    let quantity = 0;
    try {
      quantity = parseIntStrict(r.quantity ?? 0, { field: `${label}: quantity`, min: -MAX_QTY });
      if (quantity < 0 && !base.settings.allowNegativeStock) warnings.push(`${label}: stock is negative (${quantity}).`);
    } catch (e) { errors.push(`${e.message} Set to 0.`); }
    let lowStockThreshold = null;
    if (r.lowStockThreshold !== null && r.lowStockThreshold !== undefined && r.lowStockThreshold !== '') {
      try { lowStockThreshold = parseIntStrict(r.lowStockThreshold, { field: `${label}: low-stock level` }); }
      catch (e) { warnings.push(`${e.message} Cleared.`); }
    }
    let image = typeof r.image === 'string' ? r.image.trim() : '';
    if (!isValidImageRef(image)) { warnings.push(`${label}: image was invalid and has been removed.`); image = ''; }
    const components = type === 'hamper'
      ? cleanComponents(r.components, { selfId: id, knownIds: ids, errors, label })
      : [];
    const money = (v, what) => {
      if (v === undefined || v === null || v === '') return 0;
      const n = parseMoney(v);
      if (n === null) { warnings.push(`${label}: ${what} was invalid and has been set to 0.`); return 0; }
      return n;
    };
    const costPrice = type === 'hamper' ? 0 : money(r.costPrice, 'cost price');
    const packagingCost = type === 'hamper' ? money(r.packagingCost, 'packaging cost') : 0;
    const assemblyCost = type === 'hamper' ? money(r.assemblyCost, 'assembly cost') : 0;
    base.items.push({
      id, name, type, quantity, lowStockThreshold,
      sku: normalizeWhitespace(r.sku).slice(0, LIMITS.sku),
      tags: normalizeTags(r.tags),
      notes: String(r.notes ?? '').trim().slice(0, LIMITS.notes),
      image,
      components,
      costPrice, packagingCost, assemblyCost,
      fulfillment: type === 'hamper' && r.fulfillment === 'onDemand' ? 'onDemand' : 'stock',
      createdAt: validDate(r.createdAt) ? r.createdAt : nowIso(),
      updatedAt: validDate(r.updatedAt) ? r.updatedAt : nowIso(),
    });
  }

  // Pass 3: break any cycles by dropping the offending component link.
  const byId = new Map(base.items.map((i) => [i.id, i]));
  for (const hamper of base.items) {
    if (hamper.type !== 'hamper') continue;
    hamper.components = hamper.components.filter((c) => {
      const loops = reaches(byId, c.itemId, hamper.id);
      if (loops) errors.push(`"${hamper.name}": component "${byId.get(c.itemId)?.name}" created a loop and was removed.`);
      return !loops;
    });
  }

  if (Array.isArray(raw.log)) {
    base.log = raw.log
      .filter((e) => e && typeof e === 'object' && typeof e.action === 'string' && validDate(e.at))
      .slice(0, MAX_LOG)
      .map((e) => ({
        id: typeof e.id === 'string' ? e.id : createId(),
        at: e.at,
        action: e.action.slice(0, 40),
        summary: normalizeWhitespace(e.summary).slice(0, 300),
        ...(typeof e.by === 'string' && e.by ? { by: e.by.slice(0, 120) } : {}),
        changes: Array.isArray(e.changes) ? e.changes.filter((c) => c && Number.isFinite(c.before) && Number.isFinite(c.after))
          .map((c) => ({ itemId: String(c.itemId ?? ''), name: normalizeWhitespace(c.name).slice(0, LIMITS.name), before: c.before, after: c.after })) : [],
      }));
  }

  return { state: base, errors, warnings };
}

// ---------------------------------------------------------- state updates

function withChanges(state, updates, logEntry) {
  const map = new Map(updates.map((u) => [u.id, u]));
  const t = nowIso();
  const items = state.items.map((i) => (map.has(i.id) ? { ...i, ...map.get(i.id), updatedAt: t } : i));
  const log = logEntry ? [{ id: createId(), at: t, ...logEntry }, ...state.log].slice(0, MAX_LOG) : state.log;
  return { ...state, items, log, meta: { ...state.meta, updatedAt: t } };
}

function assertStockAllowed(state, item, after) {
  if (after < 0 && !state.settings.allowNegativeStock) {
    throw new InventoryError(`Not enough stock of "${item.name}" (have ${item.quantity}).`, { itemId: item.id });
  }
  if (Math.abs(after) > MAX_QTY) throw new InventoryError(`Stock of "${item.name}" would be too large.`);
}

function requireItem(state, id, type) {
  const item = getItem(state, id);
  if (!item) throw new InventoryError('That item no longer exists. It may have been deleted.');
  if (type && item.type !== type) throw new InventoryError(`"${item.name}" is not a ${typeLabel(type).toLowerCase()}.`);
  return item;
}

/**
 * Create or update an item from form input. Validates everything before touching state.
 * input: { id?, name, type, quantity, lowStockThreshold, sku, tags, notes, image, components, fulfillment }
 */
export function saveItem(state, input) {
  const errors = [];
  const existing = input.id ? getItem(state, input.id) : null;
  if (input.id && !existing) throw new InventoryError('That item no longer exists. It may have been deleted in another tab.');
  const id = existing ? existing.id : createId();

  const name = normalizeWhitespace(input.name);
  if (!name) errors.push('Name is required.');
  else if (name.length > LIMITS.name) errors.push(`Name is too long (maximum ${LIMITS.name} characters).`);
  else if (state.items.some((i) => i.id !== id && i.name.toLowerCase() === name.toLowerCase())) {
    errors.push(`An item named "${name}" already exists.`);
  }

  const type = input.type;
  if (!ITEM_TYPES[type]) errors.push('Choose a valid category.');

  // For edits, quantity === undefined means "not changed in the form": keep the CURRENT saved stock,
  // so a teammate's assemble/dispatch made while the form was open is never overwritten.
  let quantity = existing ? existing.quantity : 0;
  if (!(existing && input.quantity === undefined)) {
    try { quantity = parseIntStrict(input.quantity, { field: 'Quantity', min: state.settings.allowNegativeStock ? -MAX_QTY : 0 }); }
    catch (e) { errors.push(e.message); }
  }

  let lowStockThreshold = null;
  if (input.lowStockThreshold !== '' && input.lowStockThreshold != null) {
    try { lowStockThreshold = parseIntStrict(input.lowStockThreshold, { field: 'Low-stock alert level' }); }
    catch (e) { errors.push(e.message); }
  }

  const sku = normalizeWhitespace(input.sku);
  if (sku.length > LIMITS.sku) errors.push(`SKU is too long (maximum ${LIMITS.sku} characters).`);
  const notes = String(input.notes ?? '').trim();
  if (notes.length > LIMITS.notes) errors.push(`Notes are too long (maximum ${LIMITS.notes} characters).`);
  const image = String(input.image ?? '').trim();
  if (!isValidImageRef(image)) errors.push('Image must be an uploaded picture or a link starting with https://');

  const moneyField = (v, label) => {
    if (v === undefined || v === null || String(v).trim() === '') return 0;
    const n = parseMoney(v);
    if (n === null) { errors.push(`${label} must be a number of rupees, 0 or more (e.g. 249.50).`); return 0; }
    return n;
  };
  const costPrice = type === 'hamper' ? 0 : moneyField(input.costPrice, 'Cost price');
  const packagingCost = type === 'hamper' ? moneyField(input.packagingCost, 'Packaging cost') : 0;
  const assemblyCost = type === 'hamper' ? moneyField(input.assemblyCost, 'Assembly cost') : 0;

  let components = [];
  if (type === 'hamper') {
    const knownIds = new Set(state.items.map((i) => i.id));
    components = cleanComponents(input.components || [], { selfId: id, knownIds, errors, label: 'Contents' });
    if (components.length && existing && wouldCreateCycle(state, id, components.map((c) => c.itemId))) {
      errors.push('These contents would create a loop (a hamper inside itself). Remove the hamper that contains this one.');
    }
  } else if (existing && existing.type === 'hamper' && type !== 'hamper') {
    // Switching a hamper to a plain item drops its recipe — allowed.
  }

  if (errors.length) throw new InventoryError(errors[0], { errors });

  const record = {
    id, name, type, quantity, lowStockThreshold, sku,
    tags: normalizeTags(input.tags), notes, image, components, costPrice, packagingCost, assemblyCost,
    fulfillment: type === 'hamper' && input.fulfillment === 'onDemand' ? 'onDemand' : 'stock',
  };

  if (existing) {
    const qtyChanged = existing.quantity !== quantity;
    return withChanges(state, [record], {
      action: 'edit',
      summary: `Edited "${name}"`,
      changes: qtyChanged ? [{ itemId: id, name, before: existing.quantity, after: quantity }] : [],
    });
  }
  const t = nowIso();
  const created = { ...record, createdAt: t, updatedAt: t };
  return {
    ...state,
    items: [...state.items, created],
    log: [{ id: createId(), at: t, action: 'create', summary: `Added "${name}" (${typeLabel(type)})`,
      changes: [{ itemId: id, name, before: 0, after: quantity }] }, ...state.log].slice(0, MAX_LOG),
    meta: { ...state.meta, updatedAt: t },
  };
}

/** Delete an item. If hampers use it, throws unless { detach: true }, which removes it from those hampers first. */
export function deleteItem(state, id, { detach = false } = {}) {
  const item = requireItem(state, id);
  const users = hampersUsing(state, id);
  if (users.length && !detach) {
    throw new InventoryError(`"${item.name}" is used in ${users.length} hamper${users.length > 1 ? 's' : ''}.`, {
      usedBy: users.map((h) => h.name),
    });
  }
  const t = nowIso();
  const items = state.items
    .filter((i) => i.id !== id)
    .map((i) => (i.type === 'hamper' && i.components.some((c) => c.itemId === id)
      ? { ...i, components: i.components.filter((c) => c.itemId !== id), updatedAt: t }
      : i));
  const detachedNote = users.length ? ` and removed it from ${users.map((h) => `"${h.name}"`).join(', ')}` : '';
  return {
    ...state,
    items,
    log: [{ id: createId(), at: t, action: 'delete', summary: `Deleted "${item.name}"${detachedNote}`,
      changes: [{ itemId: id, name: item.name, before: item.quantity, after: 0 }] }, ...state.log].slice(0, MAX_LOG),
    meta: { ...state.meta, updatedAt: t },
  };
}

/** Receive, remove, or set stock for any item. mode: 'add' | 'remove' | 'set'. */
export function adjustStock(state, id, { mode, amount, reason = '' }) {
  const item = requireItem(state, id);
  const n = parseIntStrict(amount, { field: 'Amount', min: mode === 'set' ? (state.settings.allowNegativeStock ? -MAX_QTY : 0) : 1 });
  let after;
  if (mode === 'add') after = item.quantity + n;
  else if (mode === 'remove') after = item.quantity - n;
  else if (mode === 'set') after = n;
  else throw new InventoryError('Unknown stock adjustment.');
  assertStockAllowed(state, item, after);
  if (after === item.quantity) throw new InventoryError('Stock is already at that number. Nothing changed.');
  const note = normalizeWhitespace(reason).slice(0, 200);
  const verb = { add: `Received ${n}`, remove: `Removed ${n}`, set: `Set stock to ${n}` }[mode];
  return withChanges(state, [{ id, quantity: after }], {
    action: 'adjust',
    summary: `${verb} of "${item.name}"${note ? ` — ${note}` : ''}`,
    changes: [{ itemId: id, name: item.name, before: item.quantity, after }],
  });
}

/** Plan component deductions for n hamper units. Throws with every shortfall listed; mutates nothing. */
export function planComponentUse(state, hamper, n) {
  if (!hamper.components.length) throw new InventoryError(`"${hamper.name}" has no contents yet. Edit it and add the items it contains.`);
  const shortages = [];
  const updates = [];
  const changes = [];
  for (const c of hamper.components) {
    const comp = getItem(state, c.itemId);
    if (!comp) { shortages.push('a component that no longer exists'); continue; }
    const need = c.qty * n;
    const after = comp.quantity - need;
    if (after < 0 && !state.settings.allowNegativeStock) shortages.push(`${comp.name}: need ${need}, have ${comp.quantity}`);
    if (Math.abs(after) > MAX_QTY) shortages.push(`${comp.name}: number too large`);
    updates.push({ id: comp.id, quantity: after });
    changes.push({ itemId: comp.id, name: comp.name, before: comp.quantity, after });
  }
  if (shortages.length) {
    throw new InventoryError(`Not enough stock to make ${n} × "${hamper.name}". Short: ${shortages.join('; ')}.`, { shortages });
  }
  return { updates, changes };
}

/** Assemble n hampers: deduct qty×n of each component and add n to hamper stock. */
export function assembleHampers(state, hamperId, amount) {
  const hamper = requireItem(state, hamperId, 'hamper');
  const n = parseIntStrict(amount, { field: 'Number of hampers', min: 1 });
  const { updates, changes } = planComponentUse(state, hamper, n);
  const after = hamper.quantity + n;
  assertStockAllowed(state, hamper, after);
  return withChanges(state, [...updates, { id: hamper.id, quantity: after }], {
    action: 'assemble',
    summary: `Assembled ${n} × "${hamper.name}"`,
    changes: [...changes, { itemId: hamper.id, name: hamper.name, before: hamper.quantity, after }],
  });
}

/** Dispatch n hampers. mode 'stock' deducts hamper stock; 'onDemand' deducts components directly. */
export function dispatchHampers(state, hamperId, amount, mode, reason = '') {
  const hamper = requireItem(state, hamperId, 'hamper');
  const n = parseIntStrict(amount, { field: 'Number of hampers', min: 1 });
  const useMode = mode === 'onDemand' || mode === 'stock' ? mode : hamper.fulfillment;
  const note = normalizeWhitespace(reason).slice(0, 200);
  const suffix = note ? ` — ${note}` : '';
  if (useMode === 'onDemand') {
    const { updates, changes } = planComponentUse(state, hamper, n);
    return withChanges(state, updates, {
      action: 'dispatch',
      summary: `Dispatched ${n} × "${hamper.name}" (built on demand)${suffix}`,
      changes,
    });
  }
  const after = hamper.quantity - n;
  if (after < 0 && !state.settings.allowNegativeStock) {
    throw new InventoryError(`Only ${hamper.quantity} assembled "${hamper.name}" in stock. Assemble more first, or dispatch on demand from components.`);
  }
  return withChanges(state, [{ id: hamper.id, quantity: after }], {
    action: 'dispatch',
    summary: `Dispatched ${n} × "${hamper.name}"${suffix}`,
    changes: [{ itemId: hamper.id, name: hamper.name, before: hamper.quantity, after }],
  });
}

/** Break n assembled hampers back into components. */
export function disassembleHampers(state, hamperId, amount) {
  const hamper = requireItem(state, hamperId, 'hamper');
  const n = parseIntStrict(amount, { field: 'Number of hampers', min: 1 });
  if (!hamper.components.length) throw new InventoryError(`"${hamper.name}" has no contents to return to stock.`);
  if (hamper.quantity - n < 0) throw new InventoryError(`Only ${hamper.quantity} assembled "${hamper.name}" to take apart.`);
  const updates = [{ id: hamper.id, quantity: hamper.quantity - n }];
  const changes = [{ itemId: hamper.id, name: hamper.name, before: hamper.quantity, after: hamper.quantity - n }];
  for (const c of hamper.components) {
    const comp = getItem(state, c.itemId);
    if (!comp) continue;
    const after = comp.quantity + c.qty * n;
    if (after > MAX_QTY) throw new InventoryError(`Stock of "${comp.name}" would be too large.`);
    updates.push({ id: comp.id, quantity: after });
    changes.push({ itemId: comp.id, name: comp.name, before: comp.quantity, after });
  }
  return withChanges(state, updates, { action: 'disassemble', summary: `Took apart ${n} × "${hamper.name}"`, changes });
}

/** Explicitly save a cost from the profit calculator. Hampers: saves packaging/assembly extra; items: costPrice. Stock untouched. */
export function saveCost(state, id, field, value) {
  const item = requireItem(state, id);
  const allowed = item.type === 'hamper' ? ['packagingCost', 'assemblyCost'] : ['costPrice'];
  if (!allowed.includes(field)) throw new InventoryError('That cost cannot be saved for this item.');
  const n = parseMoney(value);
  if (n === null) throw new InventoryError('Enter a cost of 0 or more, e.g. 249.50.');
  return withChanges(state, [{ id, [field]: n }], {
    action: 'cost', summary: `Saved ${field === 'costPrice' ? 'cost price' : field === 'packagingCost' ? 'packaging cost' : 'assembly cost'} ₹${n.toFixed(2)} for "${item.name}"`, changes: [],
  });
}

export function updateSettings(state, input) {
  const defaultLowStock = parseIntStrict(input.defaultLowStock, { field: 'Default low-stock level' });
  const allowNegativeStock = input.allowNegativeStock === true;
  return { ...state, settings: { ...state.settings, defaultLowStock, allowNegativeStock }, meta: { ...state.meta, updatedAt: nowIso() } };
}

// ------------------------------------------------------- import / export

export function exportPayload(state) {
  return {
    app: APP_ID,
    schemaVersion: SCHEMA_VERSION,
    exportedAt: nowIso(),
    settings: state.settings,
    meta: state.meta,
    items: state.items,
    log: state.log,
  };
}

/**
 * Validate an imported file. mode 'replace' swaps everything; 'merge' keeps current items and
 * overwrites any with the same id (or same name). Throws if the file has any error — no partial imports.
 */
export function importState(current, raw, mode = 'replace') {
  const { state: incoming, errors, warnings } = normalizeState(raw);
  if (errors.length) throw new InventoryError(`Import cancelled: ${errors[0]}`, { errors, warnings });
  if (mode === 'replace') {
    const t = nowIso();
    return {
      state: { ...incoming, meta: { ...incoming.meta, updatedAt: t, lastBackupAt: current.meta.lastBackupAt },
        log: [{ id: createId(), at: t, action: 'import', summary: `Imported ${incoming.items.length} items (replaced all)`, changes: [] }, ...incoming.log].slice(0, MAX_LOG) },
      warnings,
    };
  }
  // Merge: incoming wins on matching id; a matching name with a different id is treated as the same item.
  const byName = new Map(current.items.map((i) => [i.name.toLowerCase(), i.id]));
  const idRemap = new Map();
  for (const inc of incoming.items) {
    const existingId = byName.get(inc.name.toLowerCase());
    if (existingId && existingId !== inc.id) idRemap.set(inc.id, existingId);
  }
  const remapped = incoming.items.map((i) => ({
    ...i,
    id: idRemap.get(i.id) || i.id,
    components: i.components.map((c) => ({ ...c, itemId: idRemap.get(c.itemId) || c.itemId })),
  }));
  const incomingIds = new Set(remapped.map((i) => i.id));
  const merged = {
    ...current,
    items: [...current.items.filter((i) => !incomingIds.has(i.id)), ...remapped],
  };
  const check = normalizeState(merged);
  if (check.errors.length) throw new InventoryError(`Import cancelled: ${check.errors[0]}`, { errors: check.errors });
  const t = nowIso();
  check.state.meta = { ...current.meta, updatedAt: t };
  check.state.log = [{ id: createId(), at: t, action: 'import', summary: `Imported ${incoming.items.length} items (merged)`, changes: [] }, ...current.log].slice(0, MAX_LOG);
  return { state: check.state, warnings: [...warnings, ...check.warnings] };
}

// ------------------------------------------------------------------ search

/** Lowercase and strip accents, so "voila" finds "Voilà". */
export function foldText(value) {
  return String(value ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

const TYPE_WORDS = {
  individual: 'individual item single',
  hamper: 'hamper hampers bundle box gift',
  supply: 'supply supplies other packaging material',
};

const isAlnumChar = (ch) => /[\p{L}\p{N}]/u.test(ch);

/** Does `token` occur in folded text? Single letters/digits only match at the start of a word, so "a" finds "Clip A" but not "hamper". */
function tokenIn(text, token) {
  if (!text) return -1;
  if (token.length === 1 && isAlnumChar(token)) {
    for (let i = text.indexOf(token); i !== -1; i = text.indexOf(token, i + 1)) {
      if (i === 0 || !isAlnumChar(text[i - 1])) return i;
    }
    return -1;
  }
  return text.indexOf(token);
}

export function tokenize(query) {
  return foldText(normalizeWhitespace(query)).split(' ').filter(Boolean).slice(0, 12);
}

/**
 * Filter and rank items. Returns [{ item, score, reasons: Set<'name'|'sku'|'tag'|'notes'|'contents'|'type'>, containsNames }].
 * Every query token must match somewhere. Plain substring matching — no regex built from user text.
 */
export function searchItems(state, query, { type = 'all', lowOnly = false, sort = 'relevance' } = {}) {
  const tokens = tokenize(query);
  const byId = new Map(state.items.map((i) => [i.id, i]));
  const results = [];
  for (const item of state.items) {
    if (type !== 'all' && item.type !== type) continue;
    if (lowOnly && !isLowStock(state, item)) continue;
    const name = foldText(item.name);
    const compItems = item.type === 'hamper' ? item.components.map((c) => byId.get(c.itemId)).filter(Boolean) : [];
    const fields = {
      sku: foldText(item.sku),
      tag: foldText(item.tags.join(' | ')),
      notes: foldText(item.notes),
      type: TYPE_WORDS[item.type] || '',
    };
    let score = 0;
    const reasons = new Set();
    const containsNames = new Set();
    let ok = true;
    for (const t of tokens) {
      let hit = false;
      const ni = tokenIn(name, t);
      if (ni !== -1) {
        hit = true; reasons.add('name');
        score += name === t ? 100 : ni === 0 ? 60 : !isAlnumChar(name[ni - 1]) ? 40 : 25;
      }
      for (const [key, text] of Object.entries(fields)) {
        if (tokenIn(text, t) !== -1) { hit = true; reasons.add(key); score += { sku: 30, tag: 20, type: 8, notes: 5 }[key]; }
      }
      for (const c of compItems) {
        const cn = foldText(c.name);
        if (tokenIn(cn, t) !== -1) { hit = true; reasons.add('contents'); containsNames.add(c.name); score += cn === t ? 18 : 12; }
      }
      if (!hit) { ok = false; break; }
    }
    if (ok) results.push({ item, score, reasons, containsNames: [...containsNames] });
  }
  const byName = (a, b) => a.item.name.localeCompare(b.item.name, undefined, { sensitivity: 'base', numeric: true });
  const sorters = {
    relevance: (a, b) => (tokens.length ? b.score - a.score : 0) || byName(a, b),
    name: byName,
    stockAsc: (a, b) => a.item.quantity - b.item.quantity || byName(a, b),
    stockDesc: (a, b) => b.item.quantity - a.item.quantity || byName(a, b),
    updated: (a, b) => (b.item.updatedAt > a.item.updatedAt ? 1 : b.item.updatedAt < a.item.updatedAt ? -1 : 0) || byName(a, b),
  };
  return results.sort(sorters[sort] || sorters.relevance);
}

/** Split text into [{text, match}] segments for highlighting, accent- and case-insensitively. */
export function highlightSegments(text, query) {
  const source = String(text ?? '');
  const tokens = tokenize(query);
  if (!tokens.length || !source) return [{ text: source, match: false }];
  // Build folded text with a map back to original character positions.
  let folded = '';
  const map = [];
  const chars = Array.from(source);
  let pos = 0;
  for (const ch of chars) {
    const f = foldText(ch);
    for (let k = 0; k < f.length; k++) { folded += f[k]; map.push(pos); }
    pos += ch.length;
  }
  map.push(source.length);
  const marks = new Array(source.length).fill(false);
  for (const t of tokens) {
    const single = t.length === 1 && isAlnumChar(t);
    for (let i = folded.indexOf(t); i !== -1; i = folded.indexOf(t, i + 1)) {
      if (single && i > 0 && isAlnumChar(folded[i - 1])) continue;
      const start = map[i];
      const end = map[i + t.length] ?? source.length;
      for (let j = start; j < end; j++) marks[j] = true;
    }
  }
  const out = [];
  for (let i = 0; i < source.length; i++) {
    const last = out[out.length - 1];
    if (last && last.match === marks[i]) last.text += source[i];
    else out.push({ text: source[i], match: marks[i] });
  }
  return out;
}
