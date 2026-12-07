// Connection to the team's free Supabase project: sign-in, shared data, live updates, photo hosting.
import { SUPABASE_URL, SUPABASE_ANON_KEY } from '../config.js';

const CDN = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
export const BUCKET = 'item-images';

const url = String(SUPABASE_URL || '').trim().replace(/\/+$/, '');
const key = String(SUPABASE_ANON_KEY || '').trim();

export const isConfigured = /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(url) && key.length > 30 && !key.includes('PASTE');

let client = null;
export async function getClient() {
  if (client) return client;
  if (!isConfigured) throw new Error('The app is not connected to a database yet (see config.js).');
  let lib;
  try { lib = await import(CDN); }
  catch { throw new Error('Could not load the database library. Check your internet connection and reload.'); }
  client = lib.createClient(url, key, { auth: { persistSession: true, autoRefreshToken: true } });
  return client;
}

function friendly(error, fallback = 'Something went wrong.') {
  const msg = String(error?.message || error || '');
  if (/failed to fetch|network|load failed|fetch/i.test(msg)) return new Error("Can't reach the database. Check your internet connection. Nothing was changed.");
  if (/jwt|not signed in|auth/i.test(msg)) return new Error('Your sign-in has expired. Please sign in again.');
  if (/row-level security|permission|not allowed|unauthorized/i.test(msg)) return new Error('You do not have permission to do that.');
  if (/payload too large|too large|exceeded/i.test(msg)) return new Error('That is too large to save.');
  return new Error(msg || fallback);
}

// ------------------------------------------------------------------ auth
export async function getUser() {
  const c = await getClient();
  const { data } = await c.auth.getSession();
  return data.session?.user || null;
}

export async function signIn(email, password) {
  const c = await getClient();
  const { data, error } = await c.auth.signInWithPassword({ email: email.trim(), password });
  if (error) {
    if (/invalid login/i.test(error.message)) throw new Error('Email or password is incorrect.');
    if (/email not confirmed/i.test(error.message)) throw new Error('This email has not been confirmed yet. Ask the admin to confirm it in Supabase.');
    throw friendly(error);
  }
  return data.user;
}

export async function signOut() {
  const c = await getClient();
  await c.auth.signOut();
}

export async function onAuthChange(handler) {
  const c = await getClient();
  c.auth.onAuthStateChange((event, session) => handler(event, session?.user || null));
}

// ------------------------------------------------------------------ data
/** Returns { raw, version } — raw is the stored JSON (may be {} on first use). */
export async function fetchState() {
  const c = await getClient();
  const { data, error } = await c.from('inventory_state').select('version, data').eq('id', 1).maybeSingle();
  if (error) {
    if (/relation .* does not exist|could not find the table/i.test(error.message)) {
      throw new Error('The database is not set up yet. Run supabase/setup.sql in the Supabase SQL Editor.');
    }
    throw friendly(error, 'Could not load the inventory.');
  }
  if (!data) throw new Error('The database is not set up yet. Run supabase/setup.sql in the Supabase SQL Editor.');
  return { raw: data.data, version: Number(data.version) };
}

/** Compare-and-swap save. Resolves to the new version, or null if someone else saved first. */
export async function saveState(expectedVersion, state) {
  const c = await getClient();
  const { data, error } = await c.rpc('save_inventory', { expected_version: expectedVersion, new_data: state });
  if (error) throw friendly(error, 'Could not save.');
  return data === null || data === undefined ? null : Number(data);
}

/** Calls handler whenever anyone saves. Returns an unsubscribe function. */
export async function subscribe(handler) {
  const c = await getClient();
  const channel = c.channel('inventory-state')
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'inventory_state' }, (payload) => handler(Number(payload.new?.version)))
    .subscribe();
  return () => c.removeChannel(channel);
}

// ---------------------------------------------------------------- images
const publicPrefix = () => `${url}/storage/v1/object/public/${BUCKET}/`;

export function isHostedImage(ref) {
  return typeof ref === 'string' && ref.startsWith(publicPrefix());
}

function randomName() {
  const id = typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `items/${id}`;
}

/** Upload a compressed image Blob. Returns its public URL. */
export async function uploadImage(blob) {
  const c = await getClient();
  const ext = blob.type === 'image/webp' ? 'webp' : blob.type === 'image/png' ? 'png' : 'jpg';
  const path = `${randomName()}.${ext}`;
  const { error } = await c.storage.from(BUCKET).upload(path, blob, { contentType: blob.type, cacheControl: '31536000', upsert: false });
  if (error) throw friendly(error, 'Photo upload failed.');
  return c.storage.from(BUCKET).getPublicUrl(path).data.publicUrl;
}

/** Best-effort removal of hosted photos that are no longer used. Never throws. */
export async function deleteImages(refs) {
  const paths = [...new Set(refs.filter(isHostedImage).map((r) => decodeURIComponent(r.slice(publicPrefix().length).split('?')[0])))];
  if (!paths.length) return;
  try {
    const c = await getClient();
    await c.storage.from(BUCKET).remove(paths);
  } catch { /* an orphaned photo costs a little space, never data */ }
}

export function projectHost() {
  try { return new URL(url).host; } catch { return ''; }
}
