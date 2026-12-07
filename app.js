// Voilà Inventory — UI layer. All data rules live in inventory.js and profit.js.
import * as inv from './inventory.js';
import { calculateItemProfit, resolveItemCost, parseMoney, fmt2, BASIS } from './profit.js';
import * as remote from './remote.js';
import { runTransaction } from './sync.js';
import { compressImage, placeholderImage, formatBytes, dataUrlToBlob } from './images.js';

// ----------------------------------------------------------------- utils
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (n) => Number(n).toLocaleString('en-IN');
const money = (n) => {
  const v = Number(fmt2(n));
  return (v < 0 ? '−₹' : '₹') + Math.abs(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};
const when = (iso) => { const d = new Date(iso); return Number.isNaN(+d) ? '' : d.toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }); };

function highlight(text, query) {
  return inv.highlightSegments(text, query).map((s) => (s.match ? `<mark>${esc(s.text)}</mark>` : esc(s.text))).join('');
}

function toast(message, kind = 'ok', ms = 3800) {
  const el = document.createElement('div');
  el.className = `toast${kind === 'error' ? ' error' : ''}`;
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  el.textContent = message;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), ms);
}

function showFormError(el, error) {
  if (!error) { el.hidden = true; el.textContent = ''; return; }
  const list = error.details?.errors;
  el.innerHTML = list && list.length > 1
    ? `Please fix the following:<ul>${list.map((m) => `<li>${esc(m)}</li>`).join('')}</ul>`
    : esc(error.message || String(error));
  el.hidden = false;
}

function imgTag(item, cls = '') {
  const fallback = placeholderImage(item.name, item.type);
  const src = item.image || fallback;
  return `<img class="${cls}" src="${esc(src)}" data-fallback="${esc(fallback)}" alt="${esc(item.name)}" loading="lazy" decoding="async" referrerpolicy="no-referrer">`;
}
// Any image that fails to load is swapped for the branded placeholder (once, no loops).
document.addEventListener('error', (e) => {
  const img = e.target;
  if (img instanceof HTMLImageElement && img.dataset.fallback && img.src !== img.dataset.fallback) img.src = img.dataset.fallback;
}, true);

// ----------------------------------------------------------------- state
let state = inv.emptyState();
let version = 0;
let user = null;
let saving = 0;
const ui = { view: 'inventory', query: '', type: 'all', lowOnly: false, sort: 'relevance' };

function setSync(mode) {
  const el = $('#sync-status');
  if (!el) return;
  el.className = `sync ${mode === 'live' ? '' : mode}`;
  el.querySelector('span').textContent = { live: 'Live', saving: 'Saving…', offline: 'Offline' }[mode];
}

/** Tag new activity entries with who made them. */
function stampActor(prev, next) {
  if (!user || !next.log.length || next.log[0] === prev.log[0]) return next;
  return { ...next, log: [{ ...next.log[0], by: user.email || 'team' }, ...next.log.slice(1)] };
}

/**
 * The single gateway for every change: compute from the latest team data → save only if nobody saved
 * in between (else reload and recompute) → show. On any failure nothing changes, for anyone.
 */
async function commit(compute, successMessage) {
  saving++; setSync('saving'); document.body.classList.add('busy');
  let status = 'live';
  try {
    const res = await runTransaction({
      current: () => ({ state, version }),
      compute: (s) => stampActor(s, compute(s)),
      save: (v, next) => remote.saveState(v, next),
      reload: () => loadFromServer({ silent: true }),
    });
    state = res.state;
    version = res.version;
    renderAll();
    if (successMessage) toast(typeof successMessage === 'function' ? successMessage(state) : successMessage);
    return { ok: true };
  } catch (error) {
    if (/internet/i.test(error.message)) status = 'offline';
    renderAll();
    return { ok: false, error };
  } finally {
    saving--; document.body.classList.remove('busy');
    if (!saving) setSync(status);
  }
}

let shownRepairBanner = false;
async function loadFromServer({ silent = false } = {}) {
  const { raw, version: v } = await remote.fetchState();
  const fresh = raw && typeof raw === 'object' && !Array.isArray(raw) && !('items' in raw) && !Object.keys(raw).length;
  if (fresh) { state = inv.emptyState(); version = v; return; }
  const { state: clean, errors } = inv.normalizeState(raw);
  state = clean;
  version = v;
  if (errors.length && !shownRepairBanner) {
    shownRepairBanner = true;
    showBanner(`Some saved records had problems and are shown repaired (${errors.length}). They will be saved correctly with the next change. First issue: ${errors[0]}`);
  }
  if (!silent) setSync('live');
}

function showBanner(text) {
  const b = $('#banner');
  b.innerHTML = `${esc(text)} <button type="button" class="btn btn-ghost btn-sm" id="banner-close">Dismiss</button>`;
  b.hidden = false;
  $('#banner-close').onclick = () => { b.hidden = true; };
}

// ---------------------------------------------------------------- render
function renderAll() {
  renderStats();
  renderGrid();
  renderLog();
  renderBackup();
  renderProfitOptions();
}

function renderStats() {
  const items = state.items;
  const hampers = items.filter((i) => i.type === 'hamper');
  const low = items.filter((i) => inv.isLowStock(state, i)).length;
  const units = items.filter((i) => i.type !== 'hamper').reduce((s, i) => s + Math.max(0, i.quantity), 0);
  $('#stats').innerHTML = `
    <div class="stat"><b>${num(items.length)}</b><span>Items listed</span></div>
    <div class="stat"><b>${num(hampers.length)}</b><span>Hamper types</span></div>
    <div class="stat"><b>${num(units)}</b><span>Units of items &amp; supplies</span></div>
    <button type="button" class="stat${low ? ' alert' : ''}" id="stat-low" aria-pressed="${ui.lowOnly}"><b>${num(low)}</b><span>Low stock${ui.lowOnly ? ' · showing' : ' · tap to view'}</span></button>`;
  $('#stat-low').onclick = () => { ui.lowOnly = !ui.lowOnly; $('#low-only').checked = ui.lowOnly; renderStats(); renderGrid(); };
}

function cardHtml(result) {
  const { item, reasons, containsNames } = result;
  const q = ui.query;
  const low = inv.isLowStock(state, item);
  let extra = '';
  if (item.type === 'hamper') {
    const { max } = inv.maxBuildable(state, item);
    const byId = new Map(state.items.map((i) => [i.id, i]));
    const contents = item.components.map((c) => {
      const comp = byId.get(c.itemId);
      return comp ? `${c.qty} × ${highlight(comp.name, q)}` : '';
    }).filter(Boolean).join(', ');
    extra = `
      <div class="build">Can build <strong>${num(max)}</strong> more from contents${item.fulfillment === 'onDemand' ? ' · <em>on-demand</em>' : ''}</div>
      <p class="contents">${contents ? `Contains: ${contents}` : '<span class="warn-text">No contents yet — edit to add items.</span>'}</p>`;
  }
  const why = [];
  if (q && !reasons.has('name')) {
    if (reasons.has('contents')) why.push(`contains ${containsNames.map(esc).join(', ')}`);
    if (reasons.has('tag')) why.push('tag match');
    if (reasons.has('sku')) why.push('code match');
    if (reasons.has('notes')) why.push('notes match');
    if (reasons.has('type')) why.push('category match');
  }
  const actions = item.type === 'hamper'
    ? `<button class="btn btn-primary btn-sm" data-act="assemble">Assemble</button>
       <button class="btn btn-ghost btn-sm" data-act="dispatch">Dispatch</button>`
    : `<button class="btn btn-primary btn-sm" data-act="adjust">Update stock</button>`;
  return `
  <article class="card" data-id="${esc(item.id)}">
    <div class="card-img">${imgTag(item)}
      <span class="badge ${item.type}">${esc(inv.typeLabel(item.type))}</span>
      ${low ? '<span class="low-flag">Low stock</span>' : ''}
    </div>
    <div class="card-body">
      <h3 class="card-title">${highlight(item.name, q)}</h3>
      <p class="card-meta">${item.sku ? `${highlight(item.sku, q)} · ` : ''}Updated ${esc(when(item.updatedAt))}</p>
      <div class="qty-line"><span class="qty${item.quantity < 0 ? ' neg' : ''}">${num(item.quantity)}</span><span class="muted small">${item.type === 'hamper' ? 'assembled in stock' : 'in stock'}</span></div>
      ${extra}
      ${item.tags.length ? `<div class="tags">${item.tags.map((t) => `<span class="tag">${highlight(t, q)}</span>`).join('')}</div>` : ''}
      ${why.length ? `<p class="match-why">Found by: ${why.join(' · ')}</p>` : ''}
    </div>
    <div class="card-actions">
      ${actions}
      <span class="more-actions">
        ${item.type === 'hamper' ? '<button class="icon-btn" data-act="disassemble" title="Take apart" aria-label="Take apart hampers"><svg viewBox="0 0 24 24"><path d="M4 9h16v11H4zM3 5h18v4H3zM12 12v5M9.5 14.5 12 17l2.5-2.5"/></svg></button>' : ''}
        <button class="icon-btn" data-act="profit" title="Profit" aria-label="Profit calculator for ${esc(item.name)}"><svg viewBox="0 0 24 24"><path d="M4 19h16M7 15l4-4 3 3 5-6"/></svg></button>
        <button class="icon-btn" data-act="edit" title="Edit" aria-label="Edit ${esc(item.name)}"><svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16v4z"/></svg></button>
        <button class="icon-btn" data-act="delete" title="Delete" aria-label="Delete ${esc(item.name)}"><svg viewBox="0 0 24 24"><path d="M5 7h14M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg></button>
      </span>
    </div>
  </article>`;
}

function renderGrid() {
  const results = inv.searchItems(state, ui.query, { type: ui.type, lowOnly: ui.lowOnly, sort: ui.sort });
  const grid = $('#grid');
  const empty = $('#empty');
  grid.innerHTML = results.map(cardHtml).join('');
  const total = state.items.length;
  const filtered = ui.query.trim() || ui.type !== 'all' || ui.lowOnly;
  $('#result-count').textContent = total === 0 ? '' : filtered
    ? `${results.length} of ${total} item${total === 1 ? '' : 's'} shown`
    : `${total} item${total === 1 ? '' : 's'}`;
  if (results.length) { empty.hidden = true; return; }
  empty.hidden = false;
  empty.innerHTML = total === 0
    ? `<h2>Your inventory is empty</h2><p class="muted">Add individual items first (like clips, candles, chocolates), then create hampers from them.</p>
       <div class="row-btns" style="justify-content:center"><button class="btn btn-primary" id="empty-add">Add your first item</button></div>`
    : `<h2>No matches</h2><p class="muted">Nothing matches${ui.query.trim() ? ` “${esc(ui.query.trim())}”` : ''} with the current filters.</p>
       <div class="row-btns" style="justify-content:center"><button class="btn btn-ghost" id="empty-clear">Clear search and filters</button></div>`;
  $('#empty-add')?.addEventListener('click', () => openItemDialog());
  $('#empty-clear')?.addEventListener('click', clearFilters);
}

function clearFilters() {
  ui.query = ''; ui.type = 'all'; ui.lowOnly = false;
  $('#search').value = ''; $('#low-only').checked = false;
  $$('#type-chips button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.type === 'all')));
  renderStats(); renderGrid();
}

function renderLog() {
  const list = $('#log');
  $('#log-empty').hidden = state.log.length > 0;
  list.innerHTML = state.log.slice(0, 300).map((e) => `
    <li><time datetime="${esc(e.at)}">${esc(when(e.at))}</time>
      <div><span class="act">${esc(e.action)}</span>${esc(e.summary)}${e.by ? ` <span class="muted small">· <span class="by">${esc(e.by.split('@')[0])}</span></span>` : ''}
        ${e.changes?.length ? `<div class="chg">${e.changes.map((c) => `<span>${esc(c.name)}: ${num(c.before)} → ${num(c.after)}</span>`).join('')}</div>` : ''}
      </div></li>`).join('');
}

function renderBackup() {
  const last = state.meta.lastBackupAt;
  const days = last ? Math.floor((Date.now() - Date.parse(last)) / 86400000) : null;
  $('#backup-status').textContent = last
    ? `Last backup: ${when(last)}${days >= 7 ? ` (${days} days ago — time for a new one)` : ''}.`
    : 'No backup exported yet.';
  $('#set-low').value = state.settings.defaultLowStock;
  $('#set-neg').checked = state.settings.allowNegativeStock;
  const hosted = state.items.filter((i) => remote.isHostedImage(i.image)).length;
  $('#storage-info').innerHTML = `
    <dt>Database</dt><dd>Supabase (free) · ${esc(remote.projectHost())}</dd>
    <dt>Signed in as</dt><dd>${esc(user?.email || '—')}</dd>
    <dt>Items</dt><dd>${num(state.items.length)}</dd>
    <dt>Photos</dt><dd>${num(hosted)} hosted</dd>
    <dt>Last change</dt><dd>${esc(when(state.meta.updatedAt))}${state.log[0]?.by ? ` by ${esc(state.log[0].by)}` : ''}</dd>`;
}

// --------------------------------------------------------------- routing
function setView(view) {
  if (!['inventory', 'profit', 'activity', 'backup'].includes(view)) view = 'inventory';
  ui.view = view;
  $$('[data-view-panel]').forEach((p) => { p.hidden = p.dataset.viewPanel !== view; });
  $$('.tabs a').forEach((a) => (a.dataset.view === view ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
  if (view === 'backup') renderBackup();
  if (view === 'profit') renderProfit();
}
window.addEventListener('hashchange', () => setView(location.hash.slice(1)));

// ----------------------------------------------------------- item dialog
const itemDlg = $('#item-dialog');
let draft = null; // { id, image, origImage, origQty, photoBlob, previewUrl, components: [{itemId, qty}] }

function openItemDialog(id = null, presetType = null) {
  const item = id ? inv.getItem(state, id) : null;
  if (id && !item) { toast('That item no longer exists.', 'error'); return; }
  if (draft?.previewUrl) URL.revokeObjectURL(draft.previewUrl);
  draft = { id, image: item?.image || '', origImage: item?.image || '', origQty: item ? String(item.quantity) : null,
    photoBlob: null, previewUrl: '', components: item ? item.components.map((c) => ({ ...c })) : [] };
  const f = $('#item-form');
  f.reset();
  $('#item-title').textContent = item ? `Edit ${item.name}` : 'Add item';
  $('#item-save').textContent = item ? 'Save changes' : 'Add item';
  $('#f-name').value = item?.name || '';
  $('#f-type').value = item?.type || presetType || 'individual';
  $('#f-qty').value = item ? item.quantity : 0;
  $('#f-qty').min = state.settings.allowNegativeStock ? '' : '0';
  $('#f-sku').value = item?.sku || '';
  $('#f-low').value = item?.lowStockThreshold ?? '';
  $('#f-low').placeholder = `Default (${state.settings.defaultLowStock})`;
  $('#f-tags').value = item?.tags.join(', ') || '';
  $('#f-notes').value = item?.notes || '';
  $('#f-cost').value = item && item.type !== 'hamper' && item.costPrice ? fmt2(item.costPrice) : '';
  $('#f-pack').value = item?.packagingCost ? fmt2(item.packagingCost) : '';
  $('#f-assembly').value = item?.assemblyCost ? fmt2(item.assemblyCost) : '';
  $(`input[name="fulfillment"][value="${item?.fulfillment === 'onDemand' ? 'onDemand' : 'stock'}"]`).checked = true;
  showFormError($('#item-error'), null);
  $('#img-help').textContent = 'Photos are compressed, then stored in the team photo library when you save.';
  syncTypeUI();
  renderImagePreview();
  itemDlg.showModal();
  if (!item) $('#f-name').focus();
}

function syncTypeUI() {
  const isHamper = $('#f-type').value === 'hamper';
  $('#components-box').hidden = !isHamper;
  $('#cost-field').hidden = isHamper;
  $('#f-qty-label').textContent = isHamper ? 'Assembled hampers in stock' : 'Quantity in stock';
  if (isHamper) renderComponents();
}

function renderImagePreview() {
  const name = $('#f-name').value || 'V';
  const type = $('#f-type').value;
  const img = $('#img-preview');
  img.dataset.fallback = placeholderImage(name, type);
  img.src = draft.previewUrl || draft.image || img.dataset.fallback;
  $('#img-clear').disabled = !(draft.previewUrl || draft.image);
}

function draftHamper() {
  return { id: draft.id || '__draft__', type: 'hamper', name: $('#f-name').value || 'This hamper', components: draft.components,
    packagingCost: parseMoney($('#f-pack').value) ?? 0, assemblyCost: parseMoney($('#f-assembly').value) ?? 0, quantity: 0 };
}

function renderComponents() {
  const byId = new Map(state.items.map((i) => [i.id, i]));
  // drop components whose items were deleted meanwhile
  draft.components = draft.components.filter((c) => byId.has(c.itemId));
  $('#components-list').innerHTML = draft.components.length
    ? draft.components.map((c) => {
      const it = byId.get(c.itemId);
      return `<div class="comp-row" data-cid="${esc(c.itemId)}">
        <span class="name">${esc(it.name)}<small>${esc(inv.typeLabel(it.type))} · ${num(it.quantity)} in stock</small></span>
        <input type="number" inputmode="numeric" min="1" step="1" value="${c.qty}" aria-label="Quantity of ${esc(it.name)} per hamper">
        <button type="button" class="icon-btn" data-remove aria-label="Remove ${esc(it.name)}"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
      </div>`;
    }).join('')
    : '<p class="help">No items added yet.</p>';

  const used = new Set(draft.components.map((c) => c.itemId));
  const eligible = (draft.id ? inv.eligibleComponents(state, draft.id) : state.items)
    .filter((i) => !used.has(i.id))
    .sort((a, b) => a.name.localeCompare(b.name));
  const sel = $('#comp-select');
  sel.innerHTML = eligible.length
    ? '<option value="">Choose an item…</option>' + eligible.map((i) => `<option value="${esc(i.id)}">${esc(i.name)} (${num(i.quantity)} in stock)</option>`).join('')
    : `<option value="">${state.items.length ? 'All items already added' : 'Add individual items first'}</option>`;
  sel.disabled = !eligible.length;
  $('#comp-add-btn').disabled = !eligible.length;
  updateBuildable();
}

function updateBuildable() {
  const valid = draft.components.every((c) => Number.isInteger(c.qty) && c.qty > 0);
  const out = $('#comp-buildable');
  if (!draft.components.length) { out.textContent = ''; $('#comp-cost').textContent = ''; return; }
  if (!valid) { out.textContent = 'Enter a whole number of at least 1 for each item.'; return; }
  const { max, limiting } = inv.maxBuildable(state, draftHamper());
  const names = limiting.map((id) => inv.getItem(state, id)?.name).filter(Boolean);
  out.innerHTML = `With current stock you can build <strong>${num(max)}</strong> hamper${max === 1 ? '' : 's'}.${names.length ? ` Limited by ${names.map(esc).join(', ')}.` : ''}`;
  const dh = draftHamper();
  const tmp = { ...state, items: [...state.items.filter((i) => i.id !== dh.id), dh] };
  const { cost, lines } = resolveItemCost(tmp, dh.id);
  const noCost = lines.filter((l) => l.noCost).length;
  $('#comp-cost').textContent = `Cost per hamper: ${money(cost)}${noCost ? ` (${noCost} item${noCost > 1 ? 's have' : ' has'} no cost price yet)` : ''}.`;
}

$('#f-type').addEventListener('change', () => { syncTypeUI(); renderImagePreview(); });
$('#f-name').addEventListener('input', () => { if (!draft.image && !draft.previewUrl) renderImagePreview(); });
$('#f-pack').addEventListener('input', updateBuildable);
$('#f-assembly').addEventListener('input', updateBuildable);
$('#comp-add-btn').addEventListener('click', () => {
  const id = $('#comp-select').value;
  const raw = $('#comp-qty').value;
  if (!id) { $('#comp-select').focus(); return; }
  let qty;
  try { qty = inv.parseIntStrict(raw, { field: 'Quantity per hamper', min: 1 }); }
  catch (e) { showFormError($('#item-error'), e); return; }
  if (draft.id && inv.wouldCreateCycle(state, draft.id, [id])) { showFormError($('#item-error'), new Error('That would put this hamper inside itself.')); return; }
  showFormError($('#item-error'), null);
  draft.components.push({ itemId: id, qty });
  $('#comp-qty').value = 1;
  renderComponents();
});
$('#components-list').addEventListener('input', (e) => {
  const row = e.target.closest('.comp-row');
  if (!row || e.target.tagName !== 'INPUT') return;
  const c = draft.components.find((x) => x.itemId === row.dataset.cid);
  const v = e.target.value.trim();
  c.qty = /^\d+$/.test(v) ? Number(v) : NaN;
  e.target.setAttribute('aria-invalid', String(!(c.qty >= 1)));
  updateBuildable();
});
$('#components-list').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-remove]');
  if (!btn) return;
  const id = btn.closest('.comp-row').dataset.cid;
  draft.components = draft.components.filter((c) => c.itemId !== id);
  renderComponents();
});

$('#img-file').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  const help = $('#img-help');
  help.textContent = 'Compressing photo…';
  try {
    const blob = await compressImage(file);
    if (draft.previewUrl) URL.revokeObjectURL(draft.previewUrl);
    draft.photoBlob = blob;
    draft.previewUrl = URL.createObjectURL(blob);
    help.textContent = `Photo ready (${formatBytes(blob.size)}). It uploads when you save.`;
  } catch (err) {
    help.textContent = err.message;
    toast(err.message, 'error');
  }
  renderImagePreview();
});
$('#img-clear').addEventListener('click', () => {
  if (draft.previewUrl) URL.revokeObjectURL(draft.previewUrl);
  draft.photoBlob = null; draft.previewUrl = ''; draft.image = '';
  $('#img-help').textContent = 'Photo will be removed when you save.';
  renderImagePreview();
});
itemDlg.addEventListener('close', () => {
  if (draft?.previewUrl) URL.revokeObjectURL(draft.previewUrl);
  if (draft) { draft.previewUrl = ''; draft.photoBlob = null; }
});

$('#item-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const saveBtn = $('#item-save');
  if (saveBtn.disabled) return;
  saveBtn.disabled = true;
  showFormError($('#item-error'), null);
  let uploaded = '';
  try {
    let image = draft.image;
    if (draft.photoBlob) {
      saveBtn.textContent = 'Uploading photo…';
      uploaded = await remote.uploadImage(draft.photoBlob);
      image = uploaded;
    }
    const qtyField = $('#f-qty').value;
    const input = {
      id: draft.id || undefined,
      name: $('#f-name').value,
      type: $('#f-type').value,
      // Unchanged stock field on an edit = keep whatever the live stock is now.
      quantity: draft.id && qtyField.trim() === draft.origQty ? undefined : qtyField,
      sku: $('#f-sku').value,
      lowStockThreshold: $('#f-low').value,
      tags: $('#f-tags').value,
      notes: $('#f-notes').value,
      image,
      costPrice: $('#f-cost').value,
      packagingCost: $('#f-pack').value,
      assemblyCost: $('#f-assembly').value,
      components: draft.components,
      fulfillment: $('input[name="fulfillment"]:checked')?.value,
    };
    saveBtn.textContent = 'Saving…';
    const name = inv.normalizeWhitespace(input.name);
    const res = await commit((s) => inv.saveItem(s, input), draft.id ? `Saved "${name}".` : `Added "${name}".`);
    if (res.ok) {
      if (draft.origImage && draft.origImage !== image) remote.deleteImages([draft.origImage]);
      itemDlg.close();
    } else {
      if (uploaded) remote.deleteImages([uploaded]);
      showFormError($('#item-error'), res.error);
    }
  } catch (err) {
    if (uploaded) remote.deleteImages([uploaded]);
    showFormError($('#item-error'), err);
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = draft?.id ? 'Save changes' : 'Add item';
  }
});

// ---------------------------------------------------- stock operations
const opDlg = $('#op-dialog');
let op = null; // { kind, id }

const OPS = {
  adjust: {
    title: (it) => `Update stock · ${it.name}`,
    modes: [['add', 'Receive / add'], ['remove', 'Use / sell / remove'], ['set', 'Set exact count']],
    label: 'Amount',
    run: (s, it, n, mode, reason) => inv.adjustStock(s, it.id, { mode, amount: n, reason }),
  },
  assemble: {
    title: (it) => `Assemble · ${it.name}`,
    label: 'Hampers to assemble',
    run: (s, it, n) => inv.assembleHampers(s, it.id, n),
  },
  dispatch: {
    title: (it) => `Dispatch · ${it.name}`,
    modes: [['stock', 'From assembled stock'], ['onDemand', 'Build on demand from contents']],
    label: 'Hampers to dispatch',
    run: (s, it, n, mode, reason) => inv.dispatchHampers(s, it.id, n, mode, reason),
  },
  disassemble: {
    title: (it) => `Take apart · ${it.name}`,
    label: 'Hampers to take apart',
    run: (s, it, n) => inv.disassembleHampers(s, it.id, n),
  },
};

function openOp(kind, id) {
  const it = inv.getItem(state, id);
  if (!it) { toast('That item no longer exists.', 'error'); return; }
  op = { kind, id };
  const def = OPS[kind];
  $('#op-title').textContent = def.title(it);
  $('#op-amount-label').textContent = def.label;
  $('#op-amount').value = kind === 'adjust' ? '' : '1';
  $('#op-reason').value = '';
  $('#op-reason-field').hidden = !(kind === 'adjust' || kind === 'dispatch');
  const modeField = $('#op-mode-field');
  if (def.modes) {
    const current = kind === 'dispatch' ? it.fulfillment : 'add';
    modeField.innerHTML = `<span class="label">Type</span>` + def.modes.map(([v, l]) =>
      `<label class="radio"><input type="radio" name="op-mode" value="${v}"${v === current ? ' checked' : ''}> ${esc(l)}</label>`).join('');
    modeField.hidden = false;
  } else { modeField.innerHTML = ''; modeField.hidden = true; }
  updateOpPreview();
  opDlg.showModal();
  $('#op-amount').focus();
}

function opMode() { return $('input[name="op-mode"]:checked')?.value; }

function updateOpPreview() {
  if (!op) return;
  const it = inv.getItem(state, op.id);
  const pv = $('#op-preview');
  const sub = $('#op-sub');
  if (!it) { pv.innerHTML = ''; return; }
  const def = OPS[op.kind];
  if (it.type === 'hamper') {
    const { max } = inv.maxBuildable(state, it);
    sub.textContent = `${num(it.quantity)} assembled in stock · can build ${num(max)} more from contents.`;
  } else {
    sub.textContent = `${num(it.quantity)} currently in stock.`;
  }
  const raw = $('#op-amount').value;
  showFormError($('#op-error'), null);
  if (raw.trim() === '') { pv.innerHTML = ''; $('#op-submit').disabled = true; return; }
  try {
    const next = def.run(state, it, raw, opMode(), $('#op-reason').value);
    const changes = next.log[0]?.changes || [];
    pv.innerHTML = `<strong>After this:</strong><table>${changes.map((c) =>
      `<tr><td>${esc(c.name)}</td><td>${num(c.before)} → <b class="${c.after < 0 ? 'short' : ''}">${num(c.after)}</b></td></tr>`).join('')}</table>`;
    $('#op-submit').disabled = false;
  } catch (err) {
    pv.innerHTML = `<span class="short">${esc(err.message)}</span>`;
    $('#op-submit').disabled = true;
  }
}

$('#op-amount').addEventListener('input', updateOpPreview);
$('#op-reason').addEventListener('input', updateOpPreview);
$('#op-mode-field').addEventListener('change', updateOpPreview);
$$('#op-dialog [data-step]').forEach((b) => b.addEventListener('click', () => {
  const input = $('#op-amount');
  const cur = /^-?\d+$/.test(input.value.trim()) ? Number(input.value) : 0;
  input.value = Math.max(op?.kind === 'adjust' && opMode() === 'set' ? 0 : 1, cur + Number(b.dataset.step));
  updateOpPreview();
}));
$('#op-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const it = inv.getItem(state, op?.id);
  if (!it) { opDlg.close(); toast('That item no longer exists.', 'error'); return; }
  const def = OPS[op.kind];
  const res = await commit((s) => def.run(s, it, $('#op-amount').value, opMode(), $('#op-reason').value), (s) => s.log[0].summary + '.');
  if (res.ok) opDlg.close();
  else { updateOpPreview(); showFormError($('#op-error'), res.error); }
});

// ----------------------------------------------------------- confirm
function confirmDialog({ title, html, okLabel = 'Confirm', danger = true }) {
  const dlg = $('#confirm-dialog');
  $('#confirm-title').textContent = title;
  $('#confirm-body').innerHTML = html;
  const ok = $('#confirm-ok');
  ok.textContent = okLabel;
  ok.className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;
  dlg.returnValue = 'cancel';
  dlg.showModal();
  return new Promise((resolve) => dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true }));
}

async function deleteFlow(id) {
  const it = inv.getItem(state, id);
  if (!it) return;
  const users = inv.hampersUsing(state, id);
  const html = users.length
    ? `<p><strong>${esc(it.name)}</strong> is part of ${users.length} hamper${users.length > 1 ? 's' : ''}:</p>
       <ul>${users.map((h) => `<li>${esc(h.name)}</li>`).join('')}</ul>
       <p>Deleting it will also remove it from ${users.length > 1 ? 'those hampers' : 'that hamper'}. Their stock counts stay the same. This affects the whole team.</p>`
    : `<p>Delete <strong>${esc(it.name)}</strong> (${num(it.quantity)} in stock) for the whole team? This cannot be undone.</p>`;
  if (!await confirmDialog({ title: 'Delete item?', html, okLabel: 'Delete' })) return;
  const res = await commit((s) => inv.deleteItem(s, id, { detach: true }), `Deleted "${it.name}".`);
  if (res.ok) remote.deleteImages([it.image]);
  else toast(res.error.message, 'error');
}

// --------------------------------------------------------------- profit
const pc = { itemId: '', basis: 'margin' };

function renderProfitOptions() {
  const sel = $('#pc-item');
  const groups = Object.entries(inv.ITEM_TYPES).map(([type, label]) => {
    const list = state.items.filter((i) => i.type === type).sort((a, b) => a.name.localeCompare(b.name));
    return list.length ? `<optgroup label="${esc(label)}s">${list.map((i) => `<option value="${esc(i.id)}">${esc(i.name)}</option>`).join('')}</optgroup>` : '';
  }).join('');
  sel.innerHTML = state.items.length ? `<option value="">Choose…</option>${groups}` : '<option value="">Add items first</option>';
  if (pc.itemId && !inv.getItem(state, pc.itemId)) { pc.itemId = ''; $('#pc-price').value = ''; $('#pc-override').value = ''; }
  sel.value = pc.itemId;
  if (ui.view === 'profit') renderProfit();
}

function renderProfit() {
  const out = $('#pc-result');
  const item = pc.itemId ? inv.getItem(state, pc.itemId) : null;
  const saveBtn = $('#pc-save-cost');
  if (!item) {
    saveBtn.hidden = true;
    $('#pc-override-help').textContent = '';
    out.innerHTML = `<h2>Result</h2><p class="muted">Choose an item or hamper and enter a selling price.</p>`;
    return;
  }
  const r = calculateItemProfit(state, item, { sellingPrice: $('#pc-price').value, overrideCost: $('#pc-override').value, basis: pc.basis });
  $('#pc-override').setAttribute('aria-invalid', String(r.overrideInvalid));
  $('#pc-override-help').textContent = r.overrideInvalid
    ? 'Not a valid amount — using the saved cost instead.'
    : `Saved cost: ${money(r.baseCost)}${item.type === 'hamper' ? ' (from contents)' : ''}.`;
  saveBtn.hidden = !(item.type !== 'hamper' && r.usingOverride && r.effectiveCost !== r.baseCost);
  saveBtn.textContent = `Save ${money(r.effectiveCost)} as cost price`;

  const basis = BASIS[r.basis];
  let head;
  if (r.status === 'empty') head = `<p class="muted">Enter a selling price to see profit.</p>`;
  else if (r.status === 'invalid') head = `<p class="warn-text">Selling price must be a number of 0 or more, e.g. 1499 or 999.50.</p>`;
  else {
    const cls = r.isLoss ? 'neg' : 'pos';
    head = `
      <span class="result-pill ${cls}">${r.isLoss ? 'Loss' : r.profitValue === 0 ? 'Break-even' : 'Profit'}</span>
      <p class="big-num ${cls}">${money(r.profitValue)}</p>
      <div class="result-grid">
        <div><span>Selling price</span><b>${money(r.sellingPrice)}</b></div>
        <div><span>Cost${r.usingOverride ? ' (what-if)' : ''}</span><b>${money(r.effectiveCost)}</b></div>
        <div><span>${esc(basis.label)}</span><b>${r.percent === null ? 'N/A' : `${fmt2(r.percent)}%`}</b></div>
      </div>
      <p class="help">${esc(basis.label)} = ${esc(basis.formula)}.${r.percentNote ? ` ${esc(r.percentNote)}` : ''}</p>`;
  }
  let breakdown = '';
  if (item.type === 'hamper') {
    breakdown = r.lines.length ? `
      <h3>Cost breakdown (per hamper)</h3>
      <table class="breakdown"><thead><tr><th>Item</th><th class="num">Qty</th><th class="num">Unit</th><th class="num">Total</th></tr></thead>
      <tbody>${r.lines.map((l) => `<tr><td>${esc(l.name)}${l.noCost ? ' <span class="warn-text">· no cost set</span>' : ''}</td><td class="num">${l.extra ? '' : num(l.qty)}</td><td class="num">${l.extra ? '' : money(l.unitCost)}</td><td class="num">${money(l.lineTotal)}</td></tr>`).join('')}</tbody>
      <tfoot><tr><td colspan="3">Saved cost</td><td class="num">${money(r.baseCost)}</td></tr></tfoot></table>
      ${r.missing ? `<p class="warn-text">${r.missing} content line${r.missing > 1 ? 's' : ''} skipped (item no longer exists).</p>` : ''}`
      : `<p class="warn-text">This hamper has no contents yet, so its cost is ${money(r.baseCost)}.</p>`;
  } else if (r.baseCost === 0) {
    breakdown = `<p class="help">No cost price saved for this item. Add one by editing the item, or try a cost above and save it.</p>`;
  }
  out.innerHTML = `<h2>${esc(item.name)}</h2><p class="muted small">${esc(inv.typeLabel(item.type))}</p>${head}${breakdown}`;
}

$('#pc-item').addEventListener('change', (e) => {
  pc.itemId = e.target.value;
  // Switching items: clear inputs so values from the previous item are never reused.
  $('#pc-price').value = '';
  $('#pc-override').value = '';
  renderProfit();
});
$('#pc-price').addEventListener('input', renderProfit);
$('#pc-override').addEventListener('input', renderProfit);
$$('input[name="pc-basis"]').forEach((r) => r.addEventListener('change', () => { pc.basis = r.value; renderProfit(); }));
$('#pc-reset').addEventListener('click', () => { $('#pc-price').value = ''; $('#pc-override').value = ''; renderProfit(); });
$('#pc-save-cost').addEventListener('click', async () => {
  const item = inv.getItem(state, pc.itemId);
  if (!item) return;
  const value = $('#pc-override').value;
  const res = await commit((s) => inv.saveCost(s, item.id, 'costPrice', value), `Saved cost price for "${item.name}".`);
  if (res.ok) { $('#pc-override').value = ''; renderProfit(); }
  else toast(res.error.message, 'error');
});

// --------------------------------------------------------- backup/import
$('#btn-export').addEventListener('click', async () => {
  try {
    const payload = inv.exportPayload(state);
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `voila-inventory-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    await commit((s) => ({ ...s, meta: { ...s.meta, lastBackupAt: new Date().toISOString() } }));
    toast(`Backup downloaded (${state.items.length} items).`);
  } catch (err) { toast(`Export failed: ${err.message}`, 'error'); }
});

/** Older backups may carry photos inside the file. Upload them to the photo library first. */
async function hostInlineImages(raw) {
  const list = Array.isArray(raw?.items) ? raw.items : [];
  const inline = list.filter((i) => i && typeof i.image === 'string' && i.image.startsWith('data:image/') && inv.isValidImageRef(i.image));
  const uploaded = [];
  try {
    for (const [n, item] of inline.entries()) {
      toast(`Uploading photos ${n + 1} of ${inline.length}…`, 'ok', 1500);
      const blob = await compressImage(await dataUrlToBlob(item.image));
      const url = await remote.uploadImage(blob);
      uploaded.push(url);
      item.image = url;
    }
  } catch (err) {
    remote.deleteImages(uploaded);
    throw err;
  }
  return uploaded;
}

$('#import-file').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  if (file.size > 60 * 1024 * 1024) { toast('That file is too large to be a backup from this app.', 'error'); return; }
  let raw;
  try { raw = JSON.parse(await file.text()); }
  catch { toast('That file is not valid JSON. Choose a backup exported from this app.', 'error'); return; }
  const mode = $('input[name="import-mode"]:checked').value;
  let preview;
  try { preview = inv.importState(state, raw, mode); }
  catch (err) {
    const extra = err.details?.errors?.length > 1 ? ` (${err.details.errors.length} problems found)` : '';
    toast(err.message + extra + ' Nothing was changed.', 'error', 7000);
    return;
  }
  const count = preview.state.items.length;
  const ok = await confirmDialog({
    title: mode === 'replace' ? 'Replace all team data?' : 'Merge backup?',
    html: mode === 'replace'
      ? `<p>This will erase the ${state.items.length} items everyone currently sees and load ${count} items from <strong>${esc(file.name)}</strong>.</p>`
      : `<p>Merge <strong>${esc(file.name)}</strong> into the team inventory. Items with the same name will be updated. There will be about ${count} items afterwards.</p>`,
    okLabel: mode === 'replace' ? 'Replace' : 'Merge', danger: mode === 'replace',
  });
  if (!ok) return;
  let uploaded = [];
  try { uploaded = await hostInlineImages(raw); }
  catch (err) { toast(`Photo upload failed: ${err.message} Nothing was imported.`, 'error', 7000); return; }
  const oldImages = mode === 'replace' ? state.items.map((i) => i.image) : [];
  let warnings = [];
  const res = await commit((s) => { const r = inv.importState(s, raw, mode); warnings = r.warnings; return r.state; },
    (s) => `Import complete: ${s.items.length} items.`);
  if (!res.ok) { remote.deleteImages(uploaded); toast(res.error.message, 'error'); return; }
  if (mode === 'replace') {
    const keep = new Set(state.items.map((i) => i.image));
    remote.deleteImages(oldImages.filter((u) => !keep.has(u)));
  }
  if (warnings.length) toast(`${warnings.length} minor issue(s) were fixed during import.`);
});

$('#settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const res = await commit((s) => inv.updateSettings(s, { defaultLowStock: $('#set-low').value, allowNegativeStock: $('#set-neg').checked }), 'Settings saved.');
  showFormError($('#settings-error'), res.ok ? null : res.error);
});

$('#btn-reset').addEventListener('click', async () => {
  const ok = await confirmDialog({
    title: 'Erase all data?',
    html: `<p>This permanently deletes all ${state.items.length} items, their photos and the activity log for <strong>everyone</strong>. Export a backup first if you might need it.</p>`,
    okLabel: 'Erase everything',
  });
  if (!ok) return;
  const images = state.items.map((i) => i.image);
  const res = await commit(() => inv.emptyState(), 'All data erased.');
  if (res.ok) remote.deleteImages(images);
  else toast(res.error.message, 'error');
});

// --------------------------------------------------------------- wiring
$('#btn-add').addEventListener('click', () => openItemDialog(null, ui.type !== 'all' ? ui.type : null));
$('#search').addEventListener('input', (e) => { ui.query = e.target.value.slice(0, 120); renderGrid(); });
$('#low-only').addEventListener('change', (e) => { ui.lowOnly = e.target.checked; renderStats(); renderGrid(); });
$('#sort').addEventListener('change', (e) => { ui.sort = e.target.value; renderGrid(); });
$('#type-chips').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-type]');
  if (!b) return;
  ui.type = b.dataset.type;
  $$('#type-chips button').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
  renderGrid();
});
$('#grid').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const id = btn.closest('.card').dataset.id;
  const act = btn.dataset.act;
  if (act === 'edit') openItemDialog(id);
  else if (act === 'delete') deleteFlow(id);
  else if (act === 'profit') { pc.itemId = id; $('#pc-price').value = ''; $('#pc-override').value = ''; location.hash = 'profit'; renderProfitOptions(); }
  else openOp(act, id);
});
$$('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));
opDlg.addEventListener('close', () => { op = null; });
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && !e.target.closest('input, textarea, select, dialog') && ui.view === 'inventory') { e.preventDefault(); $('#search').focus(); }
  if (e.key === 'Escape' && e.target === $('#search') && $('#search').value) { $('#search').value = ''; ui.query = ''; renderGrid(); }
});

// ------------------------------------------------------- live team sync
async function refreshFromServer(reason) {
  if (saving) return;
  try {
    const before = version;
    await loadFromServer({ silent: true });
    setSync('live');
    if (version === before) return;
    renderAll();
    if (itemDlg.open && draft?.id && !inv.getItem(state, draft.id)) { itemDlg.close(); toast('This item was just deleted by a teammate.', 'error'); }
    else if (itemDlg.open && $('#f-type').value === 'hamper') renderComponents();
    if ($('#op-error').hidden) updateOpPreview();
    if (reason === 'live') toast(`Updated by ${state.log[0]?.by?.split('@')[0] || 'a teammate'}.`, 'ok', 2500);
  } catch {
    setSync('offline');
  }
}
let unsubscribe = null;
async function startLiveSync() {
  try { unsubscribe?.(); unsubscribe = await remote.subscribe((v) => { if (!(v <= version)) refreshFromServer('live'); }); } catch { /* falls back to refresh on focus */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && user) refreshFromServer('focus'); });
window.addEventListener('online', () => { if (user) refreshFromServer('focus'); });
window.addEventListener('offline', () => setSync('offline'));

// -------------------------------------------------------- sign-in gate
function showGate(which, message = '') {
  $('#app-shell').hidden = true;
  $('#gate').hidden = false;
  $('#gate-loading').hidden = which !== 'loading';
  $('#signin-form').hidden = which !== 'signin';
  $('#setup-needed').hidden = which !== 'setup';
  $('#gate-error').hidden = which !== 'error';
  $('#gate-error-text').textContent = message;
  if (which === 'signin') setTimeout(() => $('#si-email').focus(), 50);
}

async function enterApp() {
  showGate('loading');
  try { await loadFromServer(); }
  catch (err) { showGate('error', err.message); return; }
  $('#gate').hidden = true;
  $('#app-shell').hidden = false;
  $('#foot-user').textContent = `Signed in as ${user.email}`;
  renderAll();
  setView(location.hash.slice(1) || 'inventory');
  setSync(navigator.onLine === false ? 'offline' : 'live');
  startLiveSync();
}

$('#signin-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = $('#si-email').value.trim();
  const pass = $('#si-pass').value;
  const errEl = $('#signin-error');
  if (!email || !pass) { showFormError(errEl, new Error('Enter your email and password.')); return; }
  const btn = $('#si-submit');
  btn.disabled = true; btn.textContent = 'Signing in…';
  try {
    user = await remote.signIn(email, pass);
    showFormError(errEl, null);
    $('#si-pass').value = '';
    await enterApp();
  } catch (err) {
    showFormError(errEl, err);
  } finally { btn.disabled = false; btn.textContent = 'Sign in'; }
});

$('#btn-signout').addEventListener('click', async () => {
  try { unsubscribe?.(); await remote.signOut(); } catch { /* signing out locally anyway */ }
  user = null; state = inv.emptyState(); version = 0;
  showGate('signin');
});
$('#gate-retry').addEventListener('click', () => start());

async function start() {
  if (!remote.isConfigured) { showGate('setup'); return; }
  showGate('loading');
  try {
    user = await remote.getUser();
    await remote.onAuthChange((event, u) => {
      if (event === 'SIGNED_OUT' && user) { user = null; showGate('signin'); }
      else if (u) user = u;
    });
  } catch (err) { showGate('error', err.message); return; }
  if (user) await enterApp(); else showGate('signin');
}
start();
