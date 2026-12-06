const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

// Try loading .env from server directory first, then root
const serverEnv = path.join(__dirname, '..', '.env');
const rootEnv = path.join(__dirname, '..', '..', '.env');
if (fs.existsSync(serverEnv)) require('dotenv').config({ path: serverEnv });
else if (fs.existsSync(rootEnv)) require('dotenv').config({ path: rootEnv });

const db = require('../db/connection');
const { requireSuperAdmin } = require('../middleware/auth');
const {
  getGeoTiffMetadata,
  renderGeoTiffTile,
  invalidateTiffCache,
  EMPTY_TILE_PNG,
} = require('../utils/geotiffTiles');

const router = express.Router();

// ── Upload & tile cache directories ───────────────────────────────────────────
const LOCAL_IMAGERY_DIR = path.join(__dirname, '..', 'uploads', 'imagery');
let UPLOAD_DIR = process.env.UPLOAD_DIR || LOCAL_IMAGERY_DIR;

// Fix common Render misconfiguration
if (UPLOAD_DIR.startsWith('/data/')) {
  UPLOAD_DIR = '/var' + UPLOAD_DIR;
}
try {
  if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
} catch (err) {
  console.error(`  ✗ Error creating upload directory ${UPLOAD_DIR}:`, err.message);
  if (UPLOAD_DIR !== LOCAL_IMAGERY_DIR) {
    UPLOAD_DIR = LOCAL_IMAGERY_DIR;
    try {
      if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    } catch (_) {}
  }
}

const TILE_CACHE_DIR = path.join(path.dirname(UPLOAD_DIR), 'tiles');
try {
  if (!fs.existsSync(TILE_CACHE_DIR)) fs.mkdirSync(TILE_CACHE_DIR, { recursive: true });
} catch (_) {}

function resolveImageryFilePath(filename) {
  const primary = path.join(UPLOAD_DIR, filename);
  if (fs.existsSync(primary)) return primary;
  const fallback = path.join(LOCAL_IMAGERY_DIR, filename);
  if (fs.existsSync(fallback)) return fallback;
  return primary;
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${Date.now()}_${safe}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 500 * 1024 * 1024 }, // 500 MB max
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const allowed = ['.tif', '.tiff', '.ecw', '.geotiff'];
    if (allowed.includes(ext)) return cb(null, true);
    cb(new Error(`Only GeoTIFF (.tif/.tiff) and ECW (.ecw) files are accepted. Got: ${ext}`));
  },
});

// ── Ensure imagery table & metadata columns exist ─────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS imagery (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    filename TEXT NOT NULL,
    original_name TEXT NOT NULL,
    file_type TEXT NOT NULL,
    file_size INTEGER DEFAULT 0,
    dataset_id INTEGER,
    uploaded_by TEXT NOT NULL,
    visible INTEGER DEFAULT 1,
    opacity REAL DEFAULT 0.85,
    bounds_json TEXT,
    crs TEXT,
    width INTEGER,
    height INTEGER,
    created_at TEXT DEFAULT (datetime('now'))
  );
`);

try {
  const cols = db.prepare('PRAGMA table_info(imagery)').all().map(c => c.name);
  if (!cols.includes('bounds_json')) db.exec('ALTER TABLE imagery ADD COLUMN bounds_json TEXT');
  if (!cols.includes('crs')) db.exec('ALTER TABLE imagery ADD COLUMN crs TEXT');
  if (!cols.includes('width')) db.exec('ALTER TABLE imagery ADD COLUMN width INTEGER');
  if (!cols.includes('height')) db.exec('ALTER TABLE imagery ADD COLUMN height INTEGER');
} catch (err) {
  console.error('  ✗ Imagery column migration error:', err.message);
}

function serializeImageryRow(r) {
  let bounds = null;
  let center = null;
  if (r.bounds_json) {
    try {
      bounds = JSON.parse(r.bounds_json);
      if (Array.isArray(bounds) && bounds.length === 2) {
        center = [(bounds[0][0] + bounds[1][0]) / 2, (bounds[0][1] + bounds[1][1]) / 2];
      }
    } catch (_) {}
  }
  return {
    id: r.id,
    name: r.name,
    filename: r.filename,
    originalName: r.original_name,
    fileType: r.file_type,
    fileSize: r.file_size,
    datasetId: r.dataset_id,
    uploadedBy: r.uploaded_by,
    visible: r.visible === 1,
    opacity: r.opacity ?? 0.85,
    bounds,
    center,
    crs: r.crs || null,
    width: r.width || null,
    height: r.height || null,
    createdAt: r.created_at,
    canRender: ['.tif', '.tiff', '.geotiff'].includes(r.file_type.toLowerCase()),
  };
}

// ── Routes ────────────────────────────────────────────────────────────────────

// GET /api/imagery — list all imagery (any authenticated user)
router.get('/', async (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'Authentication required' });
  const rows = db.prepare('SELECT * FROM imagery ORDER BY created_at DESC').all();

  const result = [];
  for (const r of rows) {
    const isTif = ['.tif', '.tiff', '.geotiff'].includes(r.file_type.toLowerCase());
    if (isTif && !r.bounds_json) {
      const filePath = resolveImageryFilePath(r.filename);
      if (fs.existsSync(filePath)) {
        try {
          const meta = await getGeoTiffMetadata(filePath);
          const boundsJson = JSON.stringify(meta.bounds);
          db.prepare('UPDATE imagery SET bounds_json = ?, crs = ?, width = ?, height = ? WHERE id = ?')
            .run(boundsJson, meta.crs, meta.width, meta.height, r.id);
          r.bounds_json = boundsJson;
          r.crs = meta.crs;
          r.width = meta.width;
          r.height = meta.height;
        } catch (err) {
          console.warn(`Imagery metadata extraction failed for #${r.id} (${r.original_name}):`, err.message);
        }
      }
    }
    result.push(serializeImageryRow(r));
  }

  res.json(result);
});

// POST /api/imagery — upload imagery (superadmin only, up to 20 files at once)
router.post('/', requireSuperAdmin, (req, res) => {
  upload.array('imagery', 20)(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.files || req.files.length === 0) return res.status(400).json({ error: 'No files uploaded' });

    const datasetId = req.body.datasetId ? parseInt(req.body.datasetId) : null;
    const inserted = [];

    for (const file of req.files) {
      const ext = path.extname(file.originalname).toLowerCase();
      const name = req.files.length === 1 && req.body.name
        ? req.body.name
        : path.basename(file.originalname, ext).replace(/[_-]/g, ' ');

      let boundsJson = null;
      let crs = null;
      let width = null;
      let height = null;

      if (['.tif', '.tiff', '.geotiff'].includes(ext)) {
        try {
          const meta = await getGeoTiffMetadata(file.path);
          boundsJson = JSON.stringify(meta.bounds);
          crs = meta.crs;
          width = meta.width;
          height = meta.height;
        } catch (metaErr) {
          console.warn(`Metadata parse warning for ${file.originalname}:`, metaErr.message);
        }
      }

      const result = db.prepare(`
        INSERT INTO imagery (name, filename, original_name, file_type, file_size, dataset_id, uploaded_by, bounds_json, crs, width, height)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(name, file.filename, file.originalname, ext, file.size, datasetId, req.user.username, boundsJson, crs, width, height);

      db.prepare('INSERT INTO activity (user_id, username, action) VALUES (?, ?, ?)')
        .run(req.user.id, req.user.username, `imagery_upload:${name}${ext}`);

      const createdRow = db.prepare('SELECT * FROM imagery WHERE id = ?').get(result.lastInsertRowid);
      inserted.push(serializeImageryRow(createdRow));
    }

    res.status(201).json({ success: true, count: inserted.length, imagery: inserted });
  });
});

// PATCH /api/imagery/:id — update visibility/opacity/name (superadmin only)
router.patch('/:id', requireSuperAdmin, (req, res) => {
  const { visible, opacity, name } = req.body;
  const id = parseInt(req.params.id);
  const row = db.prepare('SELECT * FROM imagery WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: 'Imagery not found' });

  if (visible !== undefined) db.prepare('UPDATE imagery SET visible = ? WHERE id = ?').run(visible ? 1 : 0, id);
  if (opacity !== undefined) db.prepare('UPDATE imagery SET opacity = ? WHERE id = ?').run(parseFloat(opacity), id);
  if (name !== undefined) db.prepare('UPDATE imagery SET name = ? WHERE id = ?').run(name, id);

  res.json({ success: true });
});

// DELETE /api/imagery/:id — delete imagery & its tile cache (superadmin only)
router.delete('/:id', requireSuperAdmin, (req, res) => {
  const id = parseInt(req.params.id);
  const row = db.prepare('SELECT * FROM imagery WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: 'Imagery not found' });

  const filePath = resolveImageryFilePath(row.filename);
  invalidateTiffCache(filePath);
  try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch (_) {}

  const tileDir = path.join(TILE_CACHE_DIR, String(id));
  try { if (fs.existsSync(tileDir)) fs.rmSync(tileDir, { recursive: true, force: true }); } catch (_) {}

  db.prepare('DELETE FROM imagery WHERE id = ?').run(id);
  db.prepare('INSERT INTO activity (user_id, username, action) VALUES (?, ?, ?)')
    .run(req.user.id, req.user.username, `imagery_delete:${row.name}`);

  res.json({ success: true });
});

// GET /api/imagery/:id/tile/:z/:x/:y.png — XYZ raster tile (authenticated via header or ?token=)
router.get('/:id/tile/:z/:x/:yFile', async (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'Authentication required' });

  const id = parseInt(req.params.id);
  const z = parseInt(req.params.z);
  const x = parseInt(req.params.x);
  const y = parseInt(String(req.params.yFile).replace(/\.png$/i, ''));

  if (!Number.isFinite(id) || !Number.isFinite(z) || !Number.isFinite(x) || !Number.isFinite(y) || z < 0 || z > 22) {
    return res.status(400).json({ error: 'Invalid tile coordinates' });
  }

  const row = db.prepare('SELECT * FROM imagery WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: 'Imagery not found' });

  const filePath = resolveImageryFilePath(row.filename);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found on disk' });

  try {
    const pngBuffer = await renderGeoTiffTile({
      imageryId: id,
      filePath,
      z,
      x,
      y,
      tileCacheDir: TILE_CACHE_DIR,
    });
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.send(pngBuffer);
  } catch (err) {
    console.error(`Tile render failed for imagery #${id} (${z}/${x}/${y}):`, err.message);
    res.setHeader('Content-Type', 'image/png');
    res.send(EMPTY_TILE_PNG);
  }
});

// GET /api/imagery/:id/file — serve the raw imagery file (supports Range requests)
router.get('/:id/file', (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'Authentication required' });
  const id = parseInt(req.params.id);
  const row = db.prepare('SELECT * FROM imagery WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: 'Imagery not found' });

  const filePath = resolveImageryFilePath(row.filename);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found on disk' });

  res.setHeader('Content-Type', 'image/tiff');
  res.setHeader('Content-Disposition', `inline; filename="${row.original_name}"`);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.sendFile(path.resolve(filePath));
});

module.exports = router;
