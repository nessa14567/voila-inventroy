// Photos are resized and compressed in the browser first, then uploaded to the team's free
// Supabase photo storage (see remote.js). Small files = fast loading and lots of room on the free plan.

export const MAX_SOURCE_BYTES = 20 * 1024 * 1024; // refuse files over 20 MB before decoding
export const TARGET_BYTES = 250 * 1024;          // aim for ≤ ~250 KB per photo (≈4,000 photos in 1 GB)

const dataUrlBytes = (url) => Math.ceil((url.length - url.indexOf(',') - 1) * 3 / 4);
const toBlob = (canvas, mime, quality) => new Promise((resolve) => canvas.toBlob(resolve, mime, quality));

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('That file could not be read as an image.')); };
    img.src = url;
  });
}

function supportsWebp() {
  try { return document.createElement('canvas').toDataURL('image/webp').startsWith('data:image/webp'); }
  catch { return false; }
}

/** Resize + compress an image File (or Blob) to a Blob ready to upload. Throws a friendly Error on bad input. */
export async function compressImage(file) {
  if (!file) throw new Error('No file selected.');
  if (!/^image\//.test(file.type)) throw new Error('Please choose an image file (JPG, PNG, WebP, GIF or HEIC converted to JPG).');
  if (file.size > MAX_SOURCE_BYTES) throw new Error('That image is over 20 MB. Please choose a smaller photo.');
  const img = await loadImage(file);
  if (!img.naturalWidth || !img.naturalHeight) throw new Error('That image appears to be empty.');
  const webp = supportsWebp();
  const mime = webp ? 'image/webp' : 'image/jpeg';
  let maxSide = 1200;
  let quality = 0.82;
  let out = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('This browser cannot process images.');
    if (mime === 'image/jpeg') { ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, w, h); }
    ctx.drawImage(img, 0, 0, w, h);
    out = await toBlob(canvas, mime, quality);
    if (!out) throw new Error('This browser could not compress the photo.');
    if (out.size <= TARGET_BYTES) break;
    if (quality > 0.55) quality -= 0.1; else maxSide = Math.round(maxSide * 0.8);
  }
  return out;
}

export function formatBytes(n) {
  if (!Number.isFinite(n)) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function imageBytes(ref) {
  return typeof ref === 'string' && ref.startsWith('data:') ? dataUrlBytes(ref) : 0;
}

/** Turn a data: URL (from an older backup) back into a Blob for uploading. */
export async function dataUrlToBlob(dataUrl) {
  const res = await fetch(dataUrl);
  return res.blob();
}

const PALETTE = {
  hamper: ['#001C4F', '#F2C86A'],
  individual: ['#F7E7B4', '#001C4F'],
  supply: ['#EFE6D2', '#001C4F'],
};

/** Branded placeholder shown when an item has no image or its image fails to load. */
export function placeholderImage(name = '', type = 'individual') {
  const [bg, fg] = PALETTE[type] || PALETTE.individual;
  const letters = Array.from(String(name).trim()).filter((c) => /[\p{L}\p{N}]/u.test(c)).slice(0, 2).join('').toUpperCase() || 'V';
  const safe = letters.replace(/[<>&"']/g, '');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200"><rect width="200" height="200" fill="${bg}"/>`
    + `<circle cx="100" cy="100" r="78" fill="none" stroke="${fg}" stroke-opacity=".25" stroke-width="2"/>`
    + `<text x="100" y="100" dy=".35em" text-anchor="middle" font-family="Georgia, 'Times New Roman', serif" font-size="64" fill="${fg}">${safe}</text></svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}
