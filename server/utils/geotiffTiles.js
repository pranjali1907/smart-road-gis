const fs = require('fs');
const path = require('path');
const proj4 = require('proj4');
const { PNG } = require('pngjs');

// Load geotiff via dynamic ESM import() so its ESM dependencies (e.g. quick-lru)
// work cleanly on Node 18/20 as well as Node 22/24 without ERR_REQUIRE_ESM.
let _geoTiffModulePromise = null;
function getGeoTiffModule() {
  if (!_geoTiffModulePromise) {
    _geoTiffModulePromise = import('geotiff');
  }
  return _geoTiffModulePromise;
}

const WORLD_HALF = 20037508.342789244;
const TILE_SIZE = 256;

// Pre-built transparent 1x1 PNG for out-of-bounds tiles (instantaneous response)
const EMPTY_TILE_PNG = (() => {
  const png = new PNG({ width: 1, height: 1 });
  png.data[0] = 0;
  png.data[1] = 0;
  png.data[2] = 0;
  png.data[3] = 0;
  return PNG.sync.write(png);
})();

// Bounded cache of open GeoTIFF handles + metadata so panning/zooming never re-parses headers
const tiffCache = new Map();
const MAX_CACHED_TIFFS = 8;
const inFlightTiles = new Map();

async function getCachedTiffEntry(filePath) {
  if (tiffCache.has(filePath)) {
    const entry = tiffCache.get(filePath);
    // Touch LRU order
    tiffCache.delete(filePath);
    tiffCache.set(filePath, entry);
    return entry;
  }

  const promise = (async () => {
    const GeoTIFF = await getGeoTiffModule();
    const tiff = await GeoTIFF.fromFile(filePath);
    const imageCount = await tiff.getImageCount();
    const images = [];
    for (let i = 0; i < imageCount; i++) {
      const img = await tiff.getImage(i);
      images.push({
        index: i,
        image: img,
        width: img.getWidth(),
        height: img.getHeight(),
      });
    }
    const main = images[0].image;
    const meta = extractImageMetadata(main);
    return { tiff, images, meta };
  })();

  tiffCache.set(filePath, promise);
  if (tiffCache.size > MAX_CACHED_TIFFS) {
    const oldestKey = tiffCache.keys().next().value;
    tiffCache.delete(oldestKey);
  }

  try {
    return await promise;
  } catch (err) {
    tiffCache.delete(filePath);
    throw err;
  }
}

function invalidateTiffCache(filePath) {
  tiffCache.delete(filePath);
}

/**
 * Resolve a proj4 string from GeoKeys or EPSG code.
 */
function resolveProj4FromCode(code) {
  if (!code) return null;
  const num = Number(code);
  if (!Number.isFinite(num)) return null;

  if (num === 4326) return '+proj=longlat +datum=WGS84 +no_defs';
  if (num === 3857 || num === 900913) {
    return '+proj=merc +a=6378137 +b=6378137 +lat_ts=0 +lon_0=0 +x_0=0 +y_0=0 +k=1 +units=m +nadgrids=@null +wktext +no_defs';
  }
  // WGS84 UTM North (32601..32660) & South (32701..32760)
  if (num >= 32601 && num <= 32660) {
    return `+proj=utm +zone=${num - 32600} +datum=WGS84 +units=m +no_defs`;
  }
  if (num >= 32701 && num <= 32760) {
    return `+proj=utm +zone=${num - 32700} +south +datum=WGS84 +units=m +no_defs`;
  }

  // Fallback to epsg-index JSON lookup
  try {
    const def = require(`epsg-index/s/${num}.json`);
    if (def && def.proj4) return def.proj4;
  } catch (_) {}

  return null;
}

/**
 * Extract bounding box, CRS, and WGS84 / Web Mercator bounds from a GeoTIFF image.
 */
function extractImageMetadata(image) {
  const width = image.getWidth();
  const height = image.getHeight();
  const bbox = image.getBoundingBox(); // [minX, minY, maxX, maxY] in source CRS
  const geoKeys = image.getGeoKeys() || {};
  const samplesPerPixel = image.getSamplesPerPixel();
  const noDataValue = image.getGDALNoData();

  const epsg = geoKeys.ProjectedCSTypeGeoKey || geoKeys.GeographicTypeGeoKey || null;
  let proj4Str = resolveProj4FromCode(epsg);

  // If no GeoKey EPSG found, check if bbox looks like lon/lat
  if (!proj4Str && bbox && Math.abs(bbox[0]) <= 180 && Math.abs(bbox[2]) <= 180 && Math.abs(bbox[1]) <= 90 && Math.abs(bbox[3]) <= 90) {
    proj4Str = '+proj=longlat +datum=WGS84 +no_defs';
  }

  if (!proj4Str) {
    throw new Error(`Unsupported or missing CRS (GeoKey EPSG=${epsg || 'none'})`);
  }

  const crsLabel = epsg ? `EPSG:${epsg}` : (geoKeys.GTCitationGeoKey || 'EPSG:4326');
  const toWgs84 = proj4(proj4Str, 'EPSG:4326');
  const toMerc = proj4(proj4Str, 'EPSG:3857');
  const fromMerc = proj4('EPSG:3857', proj4Str);

  // Sample perimeter points so reprojected bounds cover rotation/curvature cleanly
  const [minX, minY, maxX, maxY] = bbox;
  const sampleCoords = [
    [minX, minY], [(minX + maxX) / 2, minY], [maxX, minY],
    [maxX, (minY + maxY) / 2], [maxX, maxY], [(minX + maxX) / 2, maxY],
    [minX, maxY], [minX, (minY + maxY) / 2],
  ];

  let south = Infinity, west = Infinity, north = -Infinity, east = -Infinity;
  let mercMinX = Infinity, mercMinY = Infinity, mercMaxX = -Infinity, mercMaxY = -Infinity;

  for (const pt of sampleCoords) {
    const [lng, lat] = toWgs84.forward(pt);
    if (lat < south) south = lat;
    if (lat > north) north = lat;
    if (lng < west) west = lng;
    if (lng > east) east = lng;

    const [mx, my] = toMerc.forward(pt);
    if (mx < mercMinX) mercMinX = mx;
    if (mx > mercMaxX) mercMaxX = mx;
    if (my < mercMinY) mercMinY = my;
    if (my > mercMaxY) mercMaxY = my;
  }

  return {
    width,
    height,
    bbox,
    crs: crsLabel,
    proj4Str,
    samplesPerPixel,
    noDataValue,
    wgs84Bounds: [[south, west], [north, east]],
    center: [(south + north) / 2, (west + east) / 2],
    mercatorBounds: [mercMinX, mercMinY, mercMaxX, mercMaxY],
    fromMerc,
  };
}

/**
 * Read GeoTIFF metadata from disk without decoding pixel data.
 */
async function getGeoTiffMetadata(filePath) {
  const entry = await getCachedTiffEntry(filePath);
  const { meta } = entry;
  return {
    width: meta.width,
    height: meta.height,
    crs: meta.crs,
    bounds: meta.wgs84Bounds,
    center: meta.center,
    samplesPerPixel: meta.samplesPerPixel,
  };
}

/**
 * Choose the best overview image for a requested sample ratio.
 */
function selectImageForResolution(images, targetPixelWidth, targetPixelHeight, winW, winH) {
  const main = images[0];
  if (images.length === 1 || targetPixelWidth <= 0 || targetPixelHeight <= 0) return main;

  const scaleNeeded = Math.min(winW / targetPixelWidth, winH / targetPixelHeight);
  let chosen = main;
  for (const cand of images) {
    const downFactor = main.width / cand.width;
    if (downFactor <= scaleNeeded * 1.25 && cand.width >= chosen.width * 0.25) {
      if (cand.width < chosen.width) chosen = cand;
    }
  }
  return chosen;
}

/**
 * Convert a single sample value to 0..255 byte.
 */
function toByte(val, bitsPerSample, sampleFormat) {
  if (val === undefined || val === null || Number.isNaN(val)) return 0;
  if (bitsPerSample <= 8 && sampleFormat !== 3) {
    return val < 0 ? 0 : val > 255 ? 255 : val | 0;
  }
  if (bitsPerSample === 16 && sampleFormat !== 3) {
    return Math.max(0, Math.min(255, Math.round(val / 257)));
  }
  // Float 0..1 or 0..255
  if (val <= 1.0 && val >= 0) return Math.round(val * 255);
  return Math.max(0, Math.min(255, Math.round(val)));
}

/**
 * Render a 256x256 XYZ PNG tile for the given GeoTIFF file, with optional disk caching
 * and in-flight request deduplication.
 */
async function renderGeoTiffTile(opts) {
  const key = `${opts.imageryId}:${opts.z}:${opts.x}:${opts.y}`;
  if (inFlightTiles.has(key)) {
    return inFlightTiles.get(key);
  }
  const promise = _renderGeoTiffTileInner(opts).finally(() => {
    inFlightTiles.delete(key);
  });
  inFlightTiles.set(key, promise);
  return promise;
}

async function _renderGeoTiffTileInner({ imageryId, filePath, z, x, y, tileCacheDir }) {
  // Check disk cache first
  let cacheFile = null;
  if (tileCacheDir) {
    cacheFile = path.join(tileCacheDir, String(imageryId), String(z), String(x), `${y}.png`);
    if (fs.existsSync(cacheFile)) {
      return fs.promises.readFile(cacheFile);
    }
  }

  // Compute tile Web Mercator bounds
  const n = Math.pow(2, z);
  const tileSpan = (2 * WORLD_HALF) / n;
  const tileMinX = -WORLD_HALF + x * tileSpan;
  const tileMaxX = tileMinX + tileSpan;
  const tileMaxY = WORLD_HALF - y * tileSpan;
  const tileMinY = tileMaxY - tileSpan;

  const entry = await getCachedTiffEntry(filePath);
  const { images, meta } = entry;
  const [imgMercMinX, imgMercMinY, imgMercMaxX, imgMercMaxY] = meta.mercatorBounds;

  // Fast exit when tile doesn't overlap the raster at all
  if (tileMaxX <= imgMercMinX || tileMinX >= imgMercMaxX || tileMaxY <= imgMercMinY || tileMinY >= imgMercMaxY) {
    return EMPTY_TILE_PNG;
  }

  // Build a 17x17 reprojection lookup grid across the tile (EPSG:3857 -> source CRS)
  // Smooth coordinate projections vary negligibly across a single 256px tile,
  // so bilinear interpolation of a 17x17 grid gives sub-millimeter precision at ~100x speed.
  const GRID = 16; // 17x17 nodes
  const gridSx = new Float64Array((GRID + 1) * (GRID + 1));
  const gridSy = new Float64Array((GRID + 1) * (GRID + 1));

  const [srcMinX, srcMinY, srcMaxX, srcMaxY] = meta.bbox;
  const srcSpanX = srcMaxX - srcMinX;
  const srcSpanY = srcMaxY - srcMinY;

  let minColFrac = Infinity, maxColFrac = -Infinity;
  let minRowFrac = Infinity, maxRowFrac = -Infinity;

  for (let gy = 0; gy <= GRID; gy++) {
    const my = tileMaxY - (gy / GRID) * tileSpan;
    for (let gx = 0; gx <= GRID; gx++) {
      const mx = tileMinX + (gx / GRID) * tileSpan;
      const [sx, sy] = meta.fromMerc.forward([mx, my]);
      const colFrac = (sx - srcMinX) / srcSpanX;
      const rowFrac = (srcMaxY - sy) / srcSpanY; // top-down image rows
      const idx = gy * (GRID + 1) + gx;
      gridSx[idx] = colFrac;
      gridSy[idx] = rowFrac;
      if (colFrac < minColFrac) minColFrac = colFrac;
      if (colFrac > maxColFrac) maxColFrac = colFrac;
      if (rowFrac < minRowFrac) minRowFrac = rowFrac;
      if (rowFrac > maxRowFrac) maxRowFrac = rowFrac;
    }
  }

  // Check normalized [0..1] raster intersection
  if (maxColFrac < 0 || minColFrac > 1 || maxRowFrac < 0 || minRowFrac > 1) {
    return EMPTY_TILE_PNG;
  }

  // Pick overview or main image and compute pixel window
  const mainW = meta.width;
  const mainH = meta.height;
  const reqSpanW = Math.max(1, (maxColFrac - minColFrac) * mainW);
  const reqSpanH = Math.max(1, (maxRowFrac - minRowFrac) * mainH);
  const chosen = selectImageForResolution(images, TILE_SIZE, TILE_SIZE, reqSpanW, reqSpanH);
  const img = chosen.image;
  const imgW = chosen.width;
  const imgH = chosen.height;

  const px0 = Math.max(0, Math.floor(minColFrac * imgW) - 2);
  const py0 = Math.max(0, Math.floor(minRowFrac * imgH) - 2);
  const px1 = Math.min(imgW, Math.ceil(maxColFrac * imgW) + 2);
  const py1 = Math.min(imgH, Math.ceil(maxRowFrac * imgH) + 2);

  if (px1 <= px0 || py1 <= py0) {
    return EMPTY_TILE_PNG;
  }

  const winW = px1 - px0;
  const winH = py1 - py0;
  const readW = Math.min(winW, 512);
  const readH = Math.min(winH, 512);

  const rasters = await img.readRasters({
    window: [px0, py0, px1, py1],
    width: readW,
    height: readH,
    interleave: false,
  });

  const numBands = rasters.length;
  const bitsPerSample = (img.fileDirectory?.BitsPerSample?.[0]) || 8;
  const sampleFormat = (img.fileDirectory?.SampleFormat?.[0]) || 1;
  const noData = meta.noDataValue;
  const colorMap = img.fileDirectory?.ColorMap || null;

  const b0 = rasters[0];
  const b1 = rasters[1];
  const b2 = rasters[2];
  const b3 = rasters[3];

  const png = new PNG({ width: TILE_SIZE, height: TILE_SIZE });
  const out = png.data;
  let hasVisiblePixel = false;

  const scaleX = readW / winW;
  const scaleY = readH / winH;

  for (let ty = 0; ty < TILE_SIZE; ty++) {
    const vNorm = (ty + 0.5) / TILE_SIZE;
    const gyf = vNorm * GRID;
    const gy0 = Math.min(GRID - 1, Math.floor(gyf));
    const tyf = gyf - gy0;

    for (let tx = 0; tx < TILE_SIZE; tx++) {
      const uNorm = (tx + 0.5) / TILE_SIZE;
      const gxf = uNorm * GRID;
      const gx0 = Math.min(GRID - 1, Math.floor(gxf));
      const txf = gxf - gx0;

      const i00 = gy0 * (GRID + 1) + gx0;
      const i10 = i00 + 1;
      const i01 = i00 + (GRID + 1);
      const i11 = i01 + 1;

      const colFrac =
        gridSx[i00] * (1 - txf) * (1 - tyf) +
        gridSx[i10] * txf * (1 - tyf) +
        gridSx[i01] * (1 - txf) * tyf +
        gridSx[i11] * txf * tyf;

      const rowFrac =
        gridSy[i00] * (1 - txf) * (1 - tyf) +
        gridSy[i10] * txf * (1 - tyf) +
        gridSy[i01] * (1 - txf) * tyf +
        gridSy[i11] * txf * tyf;

      if (colFrac < 0 || colFrac >= 1 || rowFrac < 0 || rowFrac >= 1) continue;

      const imgCol = colFrac * imgW - px0;
      const imgRow = rowFrac * imgH - py0;
      const rx = Math.floor(imgCol * scaleX);
      const ry = Math.floor(imgRow * scaleY);

      if (rx < 0 || rx >= readW || ry < 0 || ry >= readH) continue;

      const srcIdx = ry * readW + rx;
      const dstIdx = (ty * TILE_SIZE + tx) * 4;

      if (numBands >= 4) {
        const a = toByte(b3[srcIdx], bitsPerSample, sampleFormat);
        if (a === 0) continue;
        const r = toByte(b0[srcIdx], bitsPerSample, sampleFormat);
        const g = toByte(b1[srcIdx], bitsPerSample, sampleFormat);
        const b = toByte(b2[srcIdx], bitsPerSample, sampleFormat);
        if (noData !== null && noData !== undefined && r === noData && g === noData && b === noData) continue;
        out[dstIdx] = r;
        out[dstIdx + 1] = g;
        out[dstIdx + 2] = b;
        out[dstIdx + 3] = a;
        hasVisiblePixel = true;
      } else if (numBands === 3) {
        const v0 = b0[srcIdx], v1 = b1[srcIdx], v2 = b2[srcIdx];
        if (noData !== null && noData !== undefined && v0 === noData && v1 === noData && v2 === noData) continue;
        const r = toByte(v0, bitsPerSample, sampleFormat);
        const g = toByte(v1, bitsPerSample, sampleFormat);
        const b = toByte(v2, bitsPerSample, sampleFormat);
        out[dstIdx] = r;
        out[dstIdx + 1] = g;
        out[dstIdx + 2] = b;
        out[dstIdx + 3] = 255;
        hasVisiblePixel = true;
      } else if (numBands === 1) {
        const v = b0[srcIdx];
        if (noData !== null && noData !== undefined && v === noData) continue;
        if (colorMap) {
          const nColors = colorMap.length / 3;
          const ci = Math.max(0, Math.min(nColors - 1, v | 0));
          out[dstIdx] = Math.round(colorMap[ci] / 257);
          out[dstIdx + 1] = Math.round(colorMap[ci + nColors] / 257);
          out[dstIdx + 2] = Math.round(colorMap[ci + 2 * nColors] / 257);
          out[dstIdx + 3] = 255;
        } else {
          const gray = toByte(v, bitsPerSample, sampleFormat);
          out[dstIdx] = gray;
          out[dstIdx + 1] = gray;
          out[dstIdx + 2] = gray;
          out[dstIdx + 3] = 255;
        }
        hasVisiblePixel = true;
      }
    }
  }

  const buffer = hasVisiblePixel ? PNG.sync.write(png) : EMPTY_TILE_PNG;

  if (cacheFile) {
    try {
      await fs.promises.mkdir(path.dirname(cacheFile), { recursive: true });
      await fs.promises.writeFile(cacheFile, buffer);
    } catch (_) {
      // Non-fatal if cache write fails
    }
  }

  return buffer;
}

module.exports = {
  getGeoTiffMetadata,
  renderGeoTiffTile,
  invalidateTiffCache,
  EMPTY_TILE_PNG,
};
