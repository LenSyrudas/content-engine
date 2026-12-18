import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const EXTENSIONS = {
  image: ['.png', '.jpg', '.jpeg', '.webp'], logo: ['.png', '.jpg', '.jpeg', '.webp', '.svg'],
  footage: ['.mp4', '.mov', '.webm', '.m4v'], audio: ['.wav', '.mp3', '.m4a', '.aac', '.flac', '.ogg'],
  font: ['.ttf', '.otf'],
};
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.m4v': 'video/mp4', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.ttf': 'font/ttf', '.otf': 'font/otf' };

function studioRoot(dataRoot) { return path.join(dataRoot, 'content_engine', 'studio'); }
async function readList(dataRoot, name) {
  try { return JSON.parse(await readFile(path.join(studioRoot(dataRoot), `${name}.json`), 'utf8')); } catch { return []; }
}
async function writeList(dataRoot, name, value) {
  const root = studioRoot(dataRoot);
  await mkdir(root, { recursive: true });
  const temporary = path.join(root, `${name}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
  await writeFile(temporary, JSON.stringify(value, null, 2));
  await rename(temporary, path.join(root, `${name}.json`));
}

const listUpdates = new Map();
async function updateList(dataRoot, name, mutate) {
  // Serialize read-modify-write per list so concurrent uploads cannot drop records.
  const key = `${dataRoot}\u0000${name}`;
  const run = (listUpdates.get(key) || Promise.resolve()).catch(() => {}).then(async () => {
    await writeList(dataRoot, name, mutate(await readList(dataRoot, name)));
  });
  listUpdates.set(key, run);
  return run;
}

export async function loadStudioSelection(dataRoot, brandKitId, assetIds) {
  const [assets, kits] = await Promise.all([readList(dataRoot, 'assets'), readList(dataRoot, 'brand-kits')]);
  const selected = assets.filter((asset) => assetIds.includes(asset.id));
  if (selected.length !== new Set(assetIds).size) throw new Error('One or more selected assets no longer exist.');
  const kit = kits.find((item) => item.id === brandKitId) || null;
  if (brandKitId && !kit) throw new Error('The selected brand kit no longer exists.');
  const logo = kit?.logoAssetId ? assets.find((asset) => asset.id === kit.logoAssetId) : null;
  const font = kit?.fontAssetId ? assets.find((asset) => asset.id === kit.fontAssetId) : null;
  return {
    brandKit: kit ? { ...kit, logoFile: logo?.storedName || null, fontFile: font?.storedName || null } : {},
    assets: [...new Map([...selected, logo, font].filter(Boolean).map((asset) => [asset.id, asset])).values()],
    files: [...new Map([...selected, logo, font].filter(Boolean).map((asset) => [asset.id, asset])).values()],
  };
}

export async function registerStudio(app, { dataRoot }) {
  await mkdir(path.join(studioRoot(dataRoot), 'files'), { recursive: true });
  app.get('/api/studio/assets', async (_req, res) => res.json(await readList(dataRoot, 'assets')));
  app.post('/api/studio/assets', async (req, res) => {
    try {
      const kind = String(req.headers['x-asset-kind'] || 'image');
      if (!EXTENSIONS[kind]) return res.status(400).json({ error: 'Unsupported asset category.' });
      const originalName = path.basename(String(req.headers['x-file-name'] || 'asset')).slice(0, 180);
      const extension = path.extname(originalName).toLowerCase();
      if (!EXTENSIONS[kind].includes(extension)) return res.status(400).json({ error: `This file type is not supported for ${kind}.` });
      if (req.headers['x-rights-confirmed'] !== 'true') return res.status(400).json({ error: 'Confirm that you have rights to use this asset.' });
      if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Choose a non-empty asset.' });
      const id = randomUUID();
      const storedName = `${id}${extension}`;
      await writeFile(path.join(studioRoot(dataRoot), 'files', storedName), req.body);
      const asset = {
        id, kind, name: originalName, storedName, extension, mime: MIME[extension] || 'application/octet-stream',
        size: req.body.length, license: String(req.headers['x-license'] || 'Owned / licensed').slice(0, 240),
        provenance: String(req.headers['x-provenance'] || 'User supplied').slice(0, 500),
        rightsConfirmed: true, sha256: createHash('sha256').update(req.body).digest('hex'), createdAt: new Date().toISOString(),
      };
      await updateList(dataRoot, 'assets', (current) => { current.unshift(asset); return current; });
      res.status(201).json(asset);
    } catch (error) { res.status(400).json({ error: error.message }); }
  });
  app.get('/api/studio/assets/:id/file', async (req, res) => {
    const assets = await readList(dataRoot, 'assets');
    const asset = assets.find((item) => item.id === req.params.id);
    if (!asset) return res.status(404).json({ error: 'Asset not found.' });
    const target = path.join(studioRoot(dataRoot), 'files', asset.storedName);
    if (!existsSync(target)) return res.status(404).json({ error: 'Asset file is missing.' });
    res.type(asset.mime);
    res.sendFile(target);
  });
  app.delete('/api/studio/assets/:id', async (req, res) => {
    let removed = null;
    await updateList(dataRoot, 'assets', (assets) => {
      removed = assets.find((item) => item.id === req.params.id) || null;
      return removed ? assets.filter((item) => item.id !== req.params.id) : assets;
    });
    if (!removed) return res.status(404).json({ error: 'Asset not found.' });
    await rm(path.join(studioRoot(dataRoot), 'files', removed.storedName), { force: true });
    res.status(204).end();
  });
  app.get('/api/studio/brand-kits', async (_req, res) => res.json(await readList(dataRoot, 'brand-kits')));
  app.post('/api/studio/brand-kits', async (req, res) => {
    const name = String(req.body.name || '').trim();
    if (!name || name.length > 120) return res.status(400).json({ error: 'Give the brand kit a name of 1–120 characters.' });
    const kit = {
      id: randomUUID(), name, colors: Array.isArray(req.body.colors) ? req.body.colors.slice(0, 3) : ['#10131d', '#d8a85c', '#536dfe'],
      fontFamily: String(req.body.fontFamily || 'Segoe UI').slice(0, 100), fontAssetId: req.body.fontAssetId || null,
      logoAssetId: req.body.logoAssetId || null, intro: String(req.body.intro || '').slice(0, 120),
      outro: String(req.body.outro || '').slice(0, 240), cta: String(req.body.cta || '').slice(0, 240),
      safeMarginPercent: Math.max(5, Math.min(20, Number(req.body.safeMarginPercent || 7))), createdAt: new Date().toISOString(),
    };
    if (kit.colors.length !== 3 || kit.colors.some((color) => !/^#[0-9a-f]{6}$/i.test(color))) return res.status(400).json({ error: 'Brand colors must be three six-digit hex values.' });
    await updateList(dataRoot, 'brand-kits', (kits) => { kits.unshift(kit); return kits; });
    res.status(201).json(kit);
  });
  app.delete('/api/studio/brand-kits/:id', async (req, res) => {
    await updateList(dataRoot, 'brand-kits', (kits) => kits.filter((kit) => kit.id !== req.params.id));
    res.status(204).end();
  });
}
