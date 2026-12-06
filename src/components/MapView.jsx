import { useEffect, useRef, useMemo, useState, useCallback } from 'react';
import { MapContainer, TileLayer, Pane, useMap, useMapEvents } from 'react-leaflet';
import L from 'leaflet';
import { useRoads } from '../context/RoadsContext';
import { useDatasets } from '../context/DatasetContext';
import { fetchRoadById, fetchImagery, getImageryTileUrl } from '../api';
import { ROAD_TYPE_COLORS } from '../data/sampleRoads';
import {
  Layers, Image as ImageIcon, Eye, EyeOff, Globe, Satellite,
  Mountain, LocateFixed, RefreshCw, Compass
} from 'lucide-react';
import 'leaflet/dist/leaflet.css';

/* ── Base tile layers ───────────────────────────────────────────── */
const BASE_LAYERS = [
  {
    id: 'street',
    label: 'Street',
    icon: Globe,
    url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    maxNativeZoom: 19,
  },
  {
    id: 'satellite',
    label: 'Satellite',
    icon: Satellite,
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    attribution: 'Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics',
    maxNativeZoom: 19,
  },
  {
    id: 'hybrid',
    label: 'Hybrid',
    icon: Compass,
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    labelsUrl: 'https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
    attribution: 'Tiles &copy; Esri &mdash; Hybrid Imagery &amp; Labels',
    maxNativeZoom: 19,
  },
  {
    id: 'terrain',
    label: 'Terrain',
    icon: Mountain,
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
    attribution: 'Tiles &copy; Esri &mdash; World Topographic Map',
    maxNativeZoom: 19,
  },
];

/* ── Swaps base tile layer reactively ──────────────────────────── */
function DynamicBaseLayer({ layerId }) {
  const map = useMap();
  const tileRef = useRef(null);
  const labelsRef = useRef(null);

  useEffect(() => {
    const layer = BASE_LAYERS.find(l => l.id === layerId) || BASE_LAYERS[0];
    if (tileRef.current) { map.removeLayer(tileRef.current); tileRef.current = null; }
    if (labelsRef.current) { map.removeLayer(labelsRef.current); labelsRef.current = null; }

    const tile = L.tileLayer(layer.url, {
      attribution: layer.attribution,
      maxZoom: 22,
      maxNativeZoom: layer.maxNativeZoom || 19,
      tileSize: 256,
    });
    tile.addTo(map);
    tile.setZIndex(0);
    tileRef.current = tile;

    if (layer.labelsUrl) {
      const labels = L.tileLayer(layer.labelsUrl, {
        opacity: 0.9,
        maxZoom: 22,
        maxNativeZoom: layer.maxNativeZoom || 19,
        tileSize: 256,
      });
      labels.addTo(map);
      labels.setZIndex(1);
      labelsRef.current = labels;
    }

    return () => {
      if (tileRef.current) { map.removeLayer(tileRef.current); tileRef.current = null; }
      if (labelsRef.current) { map.removeLayer(labelsRef.current); labelsRef.current = null; }
    };
  }, [layerId, map]);

  return null;
}

const SANGLI_CENTER = [16.852, 74.570];

/* ─── Zoom-responsive line weight (crisp, non-bulky road mapping) ─── */
function getWeightForZoom(z) {
  if (z >= 19) return 3.8;
  if (z >= 18) return 3.2;
  if (z >= 17) return 2.6;
  if (z >= 16) return 2.1;
  if (z >= 15) return 1.6;
  if (z >= 14) return 1.2;
  return 0.9;
}

/* ─── Fly to a selected road ─── */
function FlyToRoad({ road }) {
  const map = useMap();
  const roadId = road?.id;
  const roadRef = useRef(road);

  useEffect(() => {
    roadRef.current = road;
  }, [road]);

  useEffect(() => {
    if (!roadId) return;

    const extractLatLngs = (geom) => {
      if (!geom?.coordinates?.length) return [];
      if (geom.type === 'LineString') {
        return geom.coordinates.map(([lng, lat]) => [lat, lng]);
      }
      if (geom.type === 'MultiLineString') {
        return geom.coordinates.flat().map(([lng, lat]) => [lat, lng]);
      }
      return [];
    };

    const t = setTimeout(() => {
      const r = roadRef.current;
      const latLngs = extractLatLngs(r?.geometry);
      if (latLngs.length === 0) return;
      const isMobile = typeof window !== 'undefined' && window.innerWidth <= 768;
      const paddingBottomRight = isMobile ? [60, 60] : [460, 60];
      try {
        if (latLngs.length === 1) {
          map.setView(latLngs[0], 18);
        } else {
          map.flyToBounds(L.latLngBounds(latLngs), {
            paddingTopLeft: [60, 60],
            paddingBottomRight,
            maxZoom: 18,
            duration: 0.8,
          });
        }
      } catch (err) {
        console.warn('FlyToRoad failed:', err);
        if (latLngs[0]) map.setView(latLngs[0], 17);
      }
    }, 200);
    return () => clearTimeout(t);
  }, [roadId, map]);
  return null;
}

/* ─── Dedicated top-pane highlight for the currently selected road ─── */
function SelectedRoadHighlight({ road }) {
  const map = useMap();
  const groupRef = useRef(null);

  useEffect(() => {
    if (groupRef.current) {
      map.removeLayer(groupRef.current);
      groupRef.current = null;
    }
    if (!road?.geometry?.coordinates?.length) return;

    const feature = {
      type: 'Feature',
      properties: {
        id: road.id,
        srNo: road.srNo,
        fid: road.fid,
        name: road.name || `Road #${road.srNo || road.fid || road.id}`,
        roadType: road.roadType,
        length: road.length,
        width: road.width,
        status: road.status,
        zone: road.zone,
      },
      geometry: road.geometry,
    };

    const group = L.layerGroup();

    const glow = L.geoJSON(feature, {
      pane: 'selectedRoadPane',
      interactive: false,
      style: { color: '#facc15', weight: 12, opacity: 0.65, lineJoin: 'round', lineCap: 'round' },
    });

    const casing = L.geoJSON(feature, {
      pane: 'selectedRoadPane',
      interactive: false,
      style: { color: '#ffffff', weight: 8, opacity: 0.95, lineJoin: 'round', lineCap: 'round' },
    });

    const core = L.geoJSON(feature, {
      pane: 'selectedRoadPane',
      style: { color: '#2563eb', weight: 4.5, opacity: 1.0, lineJoin: 'round', lineCap: 'round' },
    });

    // Add subtle endpoint markers so even short segments stand out immediately
    const geom = road.geometry;
    const lines = geom.type === 'LineString'
      ? [geom.coordinates]
      : geom.type === 'MultiLineString'
        ? geom.coordinates
        : [];

    const endpoints = [];
    lines.forEach(line => {
      if (line.length > 0) {
        endpoints.push(line[0]);
        if (line.length > 1) endpoints.push(line[line.length - 1]);
      }
    });

    const endpointMarkers = endpoints.map(([lng, lat]) =>
      L.circleMarker([lat, lng], {
        pane: 'selectedRoadPane',
        radius: 5,
        color: '#ffffff',
        weight: 2,
        fillColor: '#2563eb',
        fillOpacity: 1,
        interactive: false,
      })
    );

    const p = feature.properties;
    core.bindPopup(`
      <div class="map-popup">
        <strong>${p.name}</strong>
        <span>FID ${p.fid ?? '—'} · Sr. No. ${p.srNo || '—'} · ${p.roadType || 'Unclassified'}</span>
        <span>Length: ${p.length || 'N/A'} km · Width: ${p.width || 'N/A'}m</span>
        <span>Status: ${p.status || 'Unknown'}</span>
        ${p.zone ? `<span>Zone: ${p.zone}</span>` : ''}
      </div>
    `);

    glow.addTo(group);
    casing.addTo(group);
    core.addTo(group);
    endpointMarkers.forEach(m => m.addTo(group));
    group.addTo(map);
    groupRef.current = group;

    const popupTimer = setTimeout(() => {
      try {
        core.openPopup();
      } catch (err) {
        console.warn('Popup open skipped:', err);
      }
    }, 850);

    return () => {
      clearTimeout(popupTimer);
      if (groupRef.current) {
        map.removeLayer(groupRef.current);
        groupRef.current = null;
      }
    };
  }, [road, map]);

  return null;
}

/* ─── Fly to requested bounds (e.g. uploaded imagery) ─── */
function FlyToBoundsController({ targetBounds }) {
  const map = useMap();

  useEffect(() => {
    if (!targetBounds?.bounds) return;
    const t = setTimeout(() => {
      try {
        const b = L.latLngBounds(targetBounds.bounds);
        if (b.isValid()) {
          map.flyToBounds(b, { padding: [40, 40], maxZoom: 19, duration: 0.8 });
        }
      } catch (err) {
        console.warn('FlyToBounds failed:', err);
      }
    }, 150);
    return () => clearTimeout(t);
  }, [targetBounds, map]);

  return null;
}

/* ─── GeoJSON roads layer (native Leaflet for performance) ─── */
function RoadsGeoJSONLayer({ roads, filter, selectedRoadId, onSelectRoad, isOutline }) {
  const map = useMap();
  const layerRef = useRef(null);
  const selectedIdRef = useRef(selectedRoadId);
  const onSelectRef = useRef(onSelectRoad);

  selectedIdRef.current = selectedRoadId;
  onSelectRef.current = onSelectRoad;

  const filteredRoads = useMemo(() => {
    if (filter === 'All') return roads;
    return roads.filter(r => r.roadType === filter);
  }, [roads, filter]);

  const geojsonData = useMemo(() => ({
    type: 'FeatureCollection',
    features: filteredRoads.map(road => ({
      type: 'Feature',
      properties: {
        id: road.id,
        srNo: road.srNo,
        fid: road.fid,
        name: road.name || `Road #${road.srNo || road.fid || road.id}`,
        roadType: road.roadType,
        length: road.length,
        width: road.width,
        status: road.status,
        zone: road.zone,
      },
      geometry: road.geometry,
    })),
  }), [filteredRoads]);

  const makeStyleFn = useCallback(() => {
    const zoom = map.getZoom();
    const w = getWeightForZoom(zoom);
    const selId = selectedIdRef.current;
    return (feature) => {
      const color = ROAD_TYPE_COLORS[feature.properties.roadType] || '#94a3b8';
      const isSelected = selId != null && String(feature.properties.id) === String(selId);

      if (isOutline) {
        return {
          color: isSelected ? '#ffffff' : '#0f172a',
          weight: isSelected ? w + 3.2 : w + 1.0,
          opacity: isSelected ? 0.95 : 0.32,
          lineJoin: 'round',
          lineCap: 'round',
        };
      }

      return {
        color: isSelected ? '#2563eb' : color,
        weight: isSelected ? w + 1.2 : w,
        opacity: isSelected ? 1.0 : 0.9,
        lineJoin: 'round',
        lineCap: 'round',
        dashArray: feature.properties.status === 'Poor' ? '5 3' : undefined,
      };
    };
  }, [map, isOutline]);

  useEffect(() => {
    if (layerRef.current) map.removeLayer(layerRef.current);
    const layer = L.geoJSON(geojsonData, {
      interactive: !isOutline,
      style: makeStyleFn(),
      onEachFeature: isOutline ? undefined : (feature, lyr) => {
        lyr.on('click', () => onSelectRef.current(feature.properties.id));
        const p = feature.properties;
        lyr.bindPopup(`
          <div class="map-popup">
            <strong>${p.name || `Road #${p.srNo || p.id}`}</strong>
            <span>FID ${p.fid} · Sr. No. ${p.srNo || '—'} · ${p.roadType || 'Unclassified'}</span>
            <span>Length: ${p.length || 'N/A'} km · Width: ${p.width || 'N/A'}m</span>
            <span>Status: ${p.status || 'Unknown'}</span>
            ${p.zone ? `<span>Zone: ${p.zone}</span>` : ''}
          </div>
        `);
      },
    });
    layer.addTo(map);
    layerRef.current = layer;
    return () => { if (layerRef.current) { map.removeLayer(layerRef.current); layerRef.current = null; } };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [geojsonData, map]);

  useEffect(() => {
    if (layerRef.current) layerRef.current.setStyle(makeStyleFn());
  }, [selectedRoadId, makeStyleFn]);

  useMapEvents({
    zoomend: () => { if (layerRef.current) layerRef.current.setStyle(makeStyleFn()); },
  });

  return null;
}

/* ── Main MapView component ────────────────────────────────── */
export default function MapView({ selectedRoadId, onSelectRoad, focusImagery }) {
  const { roads, getRoadById } = useRoads();
  const { activeDatasetId } = useDatasets();
  const [filter, setFilter] = useState('All');
  const [baseLayerId, setBaseLayerId] = useState('street');
  const [imageryList, setImageryList] = useState([]);
  const [imageryVisibility, setImageryVisibility] = useState({});
  const [imageryOpacity, setImageryOpacity] = useState({});
  const [imageryLoading, setImageryLoading] = useState(false);
  const [showImageryPanel, setShowImageryPanel] = useState(false);
  const [targetBounds, setTargetBounds] = useState(null);
  const [fetchedRoad, setFetchedRoad] = useState(null);
  const autoFocusedRef = useRef(false);

  const getRoadByIdRef = useRef(getRoadById);
  getRoadByIdRef.current = getRoadById;

  const selectedRoad = selectedRoadId
    ? (getRoadById(selectedRoadId) || fetchedRoad)
    : null;

  useEffect(() => {
    setFetchedRoad(null);
    if (!selectedRoadId || !activeDatasetId) return;
    const t = setTimeout(async () => {
      if (!getRoadByIdRef.current(selectedRoadId)) {
        const road = await fetchRoadById(activeDatasetId, selectedRoadId);
        if (road) setFetchedRoad(road);
      }
    }, 250);
    return () => clearTimeout(t);
  }, [selectedRoadId, activeDatasetId]);

  const loadImagery = useCallback(async () => {
    setImageryLoading(true);
    try {
      const list = await fetchImagery();
      setImageryList(list);
      setImageryVisibility(prev => {
        const next = { ...prev };
        list.forEach(img => {
          if (next[img.id] === undefined) next[img.id] = img.visible !== false;
        });
        return next;
      });
      setImageryOpacity(prev => {
        const next = { ...prev };
        list.forEach(img => {
          if (next[img.id] === undefined) next[img.id] = img.opacity ?? 0.85;
        });
        return next;
      });
      return list;
    } finally {
      setImageryLoading(false);
    }
  }, []);

  useEffect(() => {
    loadImagery();
  }, [loadImagery]);

  // Handle focusImagery prop (when user clicks "View on Map" from Upload page)
  useEffect(() => {
    if (!focusImagery?.id || imageryList.length === 0) return;
    const img = imageryList.find(i => i.id === focusImagery.id);
    if (img) {
      setImageryVisibility(v => ({ ...v, [img.id]: true }));
      setShowImageryPanel(true);
      if (img.bounds) {
        setTargetBounds({ bounds: img.bounds, ts: focusImagery.ts || Date.now() });
      }
    }
  }, [focusImagery, imageryList]);

  // If no roads exist yet and renderable imagery has bounds, auto-center on imagery once
  useEffect(() => {
    if (autoFocusedRef.current || focusImagery?.id || selectedRoadId) return;
    if (roads.length === 0) {
      const withBounds = imageryList.filter(i => i.canRender && i.bounds);
      if (withBounds.length > 0) {
        const combined = L.latLngBounds(withBounds[0].bounds);
        withBounds.slice(1).forEach(i => combined.extend(i.bounds));
        setTargetBounds({
          bounds: [
            [combined.getSouth(), combined.getWest()],
            [combined.getNorth(), combined.getEast()],
          ],
          ts: Date.now(),
        });
        autoFocusedRef.current = true;
      }
    }
  }, [roads.length, imageryList, focusImagery, selectedRoadId]);

  const types = useMemo(() => {
    const s = new Set(roads.map(r => r.roadType));
    return ['All', ...Array.from(s)];
  }, [roads]);

  const renderableImagery = imageryList.filter(img => img.canRender);
  const nonRenderableImagery = imageryList.filter(img => !img.canRender);

  const handleZoomToAllImagery = () => {
    const withBounds = renderableImagery.filter(i => i.bounds);
    if (withBounds.length === 0) return;
    const combined = L.latLngBounds(withBounds[0].bounds);
    withBounds.slice(1).forEach(i => combined.extend(i.bounds));
    setTargetBounds({
      bounds: [
        [combined.getSouth(), combined.getWest()],
        [combined.getNorth(), combined.getEast()],
      ],
      ts: Date.now(),
    });
  };

  return (
    <div className="map-view">
      {/* Toolbar */}
      <div className="map-toolbar">
        <div className="map-filter-group">
          <Layers size={16} />
          {types.map(t => (
            <button
              key={t}
              className={`map-filter-btn ${filter === t ? 'active' : ''}`}
              onClick={() => setFilter(t)}
            >
              {t !== 'All' && (
                <span className="filter-dot" style={{ background: ROAD_TYPE_COLORS[t] }} />
              )}
              {t || 'Unknown'}
            </button>
          ))}
        </div>

        <div className="map-toolbar-right">
          {/* Map Type / Base Layer Switcher */}
          <div className="base-layer-switcher" role="group" aria-label="Map types">
            {BASE_LAYERS.map(l => {
              const IconComp = l.icon || Globe;
              return (
                <button
                  key={l.id}
                  className={`base-layer-btn ${baseLayerId === l.id ? 'active' : ''}`}
                  onClick={() => setBaseLayerId(l.id)}
                  title={`Switch to ${l.label} map`}
                >
                  <IconComp size={13} />
                  <span>{l.label}</span>
                </button>
              );
            })}
          </div>

          {/* Imagery toggle button */}
          <button
            className={`map-filter-btn ${showImageryPanel ? 'active' : ''}`}
            onClick={() => setShowImageryPanel(v => !v)}
            title="Manage uploaded background imagery layers"
          >
            <ImageIcon size={14} />
            Imagery ({imageryList.length})
          </button>

          <div className="map-legend">
            {Object.entries(ROAD_TYPE_COLORS).map(([type, color]) => (
              <span key={type || '_unknown'} className="legend-item">
                <span className="legend-line" style={{ background: color }} />
                {type || 'Unknown'}
              </span>
            ))}
          </div>
        </div>
      </div>

      {/* Imagery panel */}
      {showImageryPanel && (
        <div className="imagery-panel">
          <div className="imagery-panel-header">
            <div className="imagery-panel-title">
              <ImageIcon size={14} /> Background Imagery Layers ({renderableImagery.length} active)
            </div>
            <div className="imagery-panel-actions">
              {renderableImagery.some(i => i.bounds) && (
                <button
                  type="button"
                  className="imagery-action-btn"
                  onClick={handleZoomToAllImagery}
                  title="Fit map to all uploaded imagery"
                >
                  <LocateFixed size={13} /> Fit All
                </button>
              )}
              <button
                type="button"
                className="imagery-action-btn"
                onClick={loadImagery}
                disabled={imageryLoading}
                title="Refresh imagery list"
              >
                <RefreshCw size={13} className={imageryLoading ? 'spin-icon' : ''} /> Refresh
              </button>
            </div>
          </div>

          {imageryList.length === 0 ? (
            <span className="imagery-empty-hint">
              No background imagery uploaded yet. Super Admins can upload GeoTIFF (.tif) layers in Upload Dataset.
            </span>
          ) : (
            <div className="imagery-layers-wrap">
              {renderableImagery.map(img => {
                const isVis = !!imageryVisibility[img.id];
                const op = imageryOpacity[img.id] ?? img.opacity ?? 0.85;
                return (
                  <div key={img.id} className={`imagery-layer-row ${isVis ? 'visible' : 'hidden-layer'}`}>
                    <button
                      className="imagery-vis-btn"
                      onClick={() => setImageryVisibility(v => ({ ...v, [img.id]: !v[img.id] }))}
                      title={isVis ? 'Hide layer' : 'Show layer'}
                    >
                      {isVis ? <Eye size={14} /> : <EyeOff size={14} />}
                    </button>
                    <span className="imagery-layer-name" title={img.originalName}>{img.name}</span>
                    {img.crs && <span className="imagery-layer-crs">{img.crs}</span>}
                    <span className="imagery-layer-type">.tif</span>
                    <input
                      type="range"
                      min="0.1"
                      max="1"
                      step="0.05"
                      value={op}
                      title={`Opacity: ${Math.round(op * 100)}%`}
                      onChange={e => setImageryOpacity(prev => ({ ...prev, [img.id]: parseFloat(e.target.value) }))}
                    />
                    {img.bounds && (
                      <button
                        type="button"
                        className="imagery-zoom-btn"
                        title={`Zoom to ${img.name}`}
                        onClick={() => {
                          setImageryVisibility(v => ({ ...v, [img.id]: true }));
                          setTargetBounds({ bounds: img.bounds, ts: Date.now() });
                        }}
                      >
                        <LocateFixed size={13} />
                      </button>
                    )}
                  </div>
                );
              })}
              {nonRenderableImagery.map(img => (
                <div key={img.id} className="imagery-layer-row imagery-ecw">
                  <EyeOff size={13} style={{ color: 'var(--text-muted)' }} />
                  <span className="imagery-layer-name">{img.name}</span>
                  <span className="imagery-layer-type ecw">ECW — convert to GeoTIFF (.tif)</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Map */}
      <div className="map-container">
        <MapContainer
          center={SANGLI_CENTER}
          zoom={15}
          maxZoom={22}
          style={{ width: '100%', height: '100%' }}
          zoomControl={true}
          preferCanvas={true}
        >
          {/* Dynamic base layer — swaps reactively */}
          <DynamicBaseLayer layerId={baseLayerId} />

          {/* Dedicated Pane for Uploaded Background Imagery: above base map (200), below road lines (400) */}
          <Pane name="imageryPane" style={{ zIndex: 250 }}>
            {renderableImagery.map(img =>
              imageryVisibility[img.id] ? (
                <TileLayer
                  key={img.id}
                  url={getImageryTileUrl(img.id)}
                  opacity={imageryOpacity[img.id] ?? img.opacity ?? 0.85}
                  tileSize={256}
                  minZoom={1}
                  maxZoom={22}
                  maxNativeZoom={21}
                  bounds={img.bounds || undefined}
                />
              ) : null
            )}
          </Pane>

          {/* Road lines (Double layer for high-contrast outlines) */}
          <RoadsGeoJSONLayer
            roads={roads}
            filter={filter}
            selectedRoadId={selectedRoadId}
            onSelectRoad={onSelectRoad}
            isOutline={true}
          />
          <RoadsGeoJSONLayer
            roads={roads}
            filter={filter}
            selectedRoadId={selectedRoadId}
            onSelectRoad={onSelectRoad}
            isOutline={false}
          />

          {/* Top-most pane for selected road highlight so it always stands out above all roads */}
          <Pane name="selectedRoadPane" style={{ zIndex: 450 }}>
            {selectedRoad && <SelectedRoadHighlight road={selectedRoad} />}
          </Pane>

          {selectedRoad && <FlyToRoad road={selectedRoad} />}
          {targetBounds && <FlyToBoundsController targetBounds={targetBounds} />}
        </MapContainer>
      </div>
    </div>
  );
}
