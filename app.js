/* ============================================================================
 * Kelikamerakartta — Minimal, Touch-First 3D Finland Traffic & Speed Cameras
 * MapLibre GL + deck.gl WebGL + Persistent IndexedDB Live Photo Archive
 * ============================================================================ */

(() => {
  const BUNDLE = window.BUNDLE || { traffic: [], speed: [], surveillance: [] };

  // Deterministic priority so live photo overlays stay rock-steady while panning
  function hashStr(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0) % 1000;
  }

  function assignTrafficPriority(list) {
    for (const c of list) {
      const roadBoost = /^VT/i.test(c.r || '') ? 400 : /^KT/i.test(c.r || '') ? 250 : /^ST/i.test(c.r || '') ? 120 : 0;
      const presetBoost = Math.min((c.p ? c.p.length : 0), 6) * 80;
      c._prio = roadBoost + presetBoost + (hashStr(c.id || c.n || '') / 1000);
    }
  }
  assignTrafficPriority(BUNDLE.traffic);

  const isCoarseDefault = window.matchMedia('(pointer: coarse)').matches;

  const state = {
    showLiveOverlay: true,
    showTraffic: true,
    showSpeed: true,
    showSurv: false,
    enable3D: true,
    heatmap: false,
    speedFilter: 'all',
    search: '',
    basemap: 'dark',
    data: BUNDLE,
    filteredTraffic: [],
    filteredSpeed: [],
    filteredSurv: [],
    scanCenter: null,
    userLocation: null,
    selectedTrafficId: null,
    stationCache: {},
    presetIndexById: {},
    presetMeasuredTime: new Map(), // presetId -> latest measuredTime epoch ms from Digitraffic
    picCacheTs: Date.now(),
    lastPointerType: isCoarseDefault ? 'touch' : 'mouse'
  };

  // Seed fallback measured times from embedded bundle station timestamps
  for (const c of BUNDLE.traffic) {
    const t = c.u ? Date.parse(c.u) : NaN;
    if (Number.isFinite(t) && c.p) {
      for (const pid of c.p) {
        if (!state.presetMeasuredTime.has(pid)) state.presetMeasuredTime.set(pid, t);
      }
    }
  }

  // ==========================================================================
  // 0. Timestamp Formatters & Persistent IndexedDB Photo Archive (PhotoStore)
  //    Stores every fetched camera photo Blob + exact takenAt timestamp across
  //    browser sessions, deduplicated by (presetId, takenAt).
  // ==========================================================================
  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function isSameLocalDay(a, b) {
    return a.getFullYear() === b.getFullYear() &&
      a.getMonth() === b.getMonth() &&
      a.getDate() === b.getDate();
  }

  function formatCompactTime(ms) {
    if (!Number.isFinite(ms)) return '';
    const d = new Date(ms);
    const now = new Date();
    const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    if (isSameLocalDay(d, now)) return hm;
    return `${d.getDate()}.${d.getMonth() + 1}. ${hm}`;
  }

  function formatFullTime(ms, includeSeconds = false) {
    if (!Number.isFinite(ms)) return 'Timestamp unavailable';
    const d = new Date(ms);
    const now = new Date();
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const hms = `${pad2(d.getHours())}:${pad2(d.getMinutes())}${includeSeconds ? ':' + pad2(d.getSeconds()) : ''}`;
    if (isSameLocalDay(d, now)) return `Today ${hms}`;
    if (isSameLocalDay(d, yesterday)) return `Yesterday ${hms}`;
    return `${d.getDate()}.${d.getMonth() + 1}.${d.getFullYear()} ${hms}`;
  }

  function formatRelativeTime(ms) {
    if (!Number.isFinite(ms)) return '';
    const diffSec = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (diffSec < 60) return 'just now';
    const mins = Math.round(diffSec / 60);
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.round(mins / 60);
    if (hrs < 48) return `${hrs}h ago`;
    const days = Math.round(hrs / 24);
    return `${days}d ago`;
  }

  function formatBytes(bytes) {
    if (!bytes) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  const photoStore = (() => {
    const DB_NAME = 'kelikamerakartta_photos_v1';
    const DB_VERSION = 1;
    let db = null;
    const metaByPreset = new Map(); // presetId -> Array<{ key, presetId, stationId, takenAt, savedAt, size }> desc
    const memoryBlobs = new Map();  // fallback if IndexedDB unavailable
    const objectUrls = new Map();   // key -> blob: object URL
    const inFlight = new Map();     // presetId -> Promise
    const fetchQueue = [];          // paced queue: max 2 concurrent image fetches
    let activeFetches = 0;
    const MAX_CONCURRENT = 2;
    let rateLimitedUntil = 0;
    let rateLimitNotifiedAt = 0;
    let totalCount = 0;
    let totalBytes = 0;
    const listeners = new Set();

    function enqueueFetch(taskFn, isStillRelevant) {
      return new Promise((resolve) => {
        fetchQueue.push({ taskFn, isStillRelevant, resolve });
        pumpQueue();
      });
    }

    function pumpQueue() {
      while (activeFetches < MAX_CONCURRENT && fetchQueue.length > 0) {
        const job = fetchQueue.shift();
        if (job.isStillRelevant && !job.isStillRelevant()) {
          job.resolve(null);
          continue;
        }
        activeFetches++;
        Promise.resolve()
          .then(job.taskFn)
          .then(res => job.resolve(res))
          .catch(() => job.resolve(null))
          .finally(() => {
            activeFetches--;
            pumpQueue();
          });
      }
    }

    function notifyStats() {
      const el = document.getElementById('archive-stats');
      const clearBtn = document.getElementById('btn-clear-archive');
      if (el) {
        el.textContent = totalCount
          ? `${totalCount.toLocaleString()} saved photo${totalCount === 1 ? '' : 's'} · ${formatBytes(totalBytes)}`
          : '0 saved photos';
      }
      if (clearBtn) clearBtn.hidden = totalCount === 0;
      listeners.forEach(fn => fn());
    }

    function indexMetaRecord(rec) {
      let list = metaByPreset.get(rec.presetId);
      if (!list) {
        list = [];
        metaByPreset.set(rec.presetId, list);
      }
      const existingIdx = list.findIndex(x => x.key === rec.key);
      if (existingIdx >= 0) {
        totalBytes -= (list[existingIdx].size || 0);
        list[existingIdx] = rec;
      } else {
        list.push(rec);
        totalCount++;
      }
      totalBytes += (rec.size || 0);
      list.sort((a, b) => b.takenAt - a.takenAt);
    }

    const ready = new Promise((resolve) => {
      if (typeof indexedDB === 'undefined') {
        notifyStats();
        resolve();
        return;
      }
      try {
        navigator.storage?.persist?.().catch(() => {});
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const idb = req.result;
          if (!idb.objectStoreNames.contains('meta')) {
            const ms = idb.createObjectStore('meta', { keyPath: 'key' });
            ms.createIndex('by_preset', 'presetId', { unique: false });
            ms.createIndex('by_takenAt', 'takenAt', { unique: false });
          }
          if (!idb.objectStoreNames.contains('blobs')) {
            idb.createObjectStore('blobs', { keyPath: 'key' });
          }
        };
        req.onsuccess = () => {
          db = req.result;
          const tx = db.transaction('meta', 'readonly');
          const allReq = tx.objectStore('meta').getAll();
          allReq.onsuccess = () => {
            for (const rec of allReq.result || []) indexMetaRecord(rec);
            notifyStats();
            resolve();
          };
          allReq.onerror = () => { notifyStats(); resolve(); };
        };
        req.onerror = () => { notifyStats(); resolve(); };
      } catch (_) {
        notifyStats();
        resolve();
      }
    });

    function saveRecord(meta, blob) {
      indexMetaRecord(meta);
      if (!objectUrls.has(meta.key)) {
        objectUrls.set(meta.key, URL.createObjectURL(blob));
      }
      notifyStats();

      if (!db) {
        memoryBlobs.set(meta.key, blob);
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(['meta', 'blobs'], 'readwrite');
          tx.objectStore('meta').put(meta);
          tx.objectStore('blobs').put({ key: meta.key, blob });
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch (_) {
          resolve();
        }
      });
    }

    async function getObjectUrl(key) {
      if (objectUrls.has(key)) return objectUrls.get(key);
      if (!db) {
        const b = memoryBlobs.get(key);
        if (!b) return null;
        const u = URL.createObjectURL(b);
        objectUrls.set(key, u);
        return u;
      }
      return new Promise((resolve) => {
        try {
          const tx = db.transaction('blobs', 'readonly');
          const req = tx.objectStore('blobs').get(key);
          req.onsuccess = () => {
            const row = req.result;
            if (row && row.blob) {
              const u = URL.createObjectURL(row.blob);
              objectUrls.set(key, u);
              resolve(u);
            } else {
              resolve(null);
            }
          };
          req.onerror = () => resolve(null);
        } catch (_) {
          resolve(null);
        }
      });
    }

    function getHistory(presetId) {
      return metaByPreset.get(presetId) || [];
    }

    function getLatestMeta(presetId) {
      const list = metaByPreset.get(presetId);
      return list && list.length ? list[0] : null;
    }

    async function loadPreset(presetId, stationId = '', opts = {}) {
      const { forceNetwork = false, cacheOnly = false, onEarlyCache = null, isStillRelevant = null } = opts;
      await ready;

      const latest = getLatestMeta(presetId);
      let cachedUrl = null;
      if (latest) {
        cachedUrl = await getObjectUrl(latest.key);
        if (cachedUrl && onEarlyCache) onEarlyCache(latest, cachedUrl);
      }

      const knownMeasured = state.presetMeasuredTime.get(presetId) || 0;

      // Always serve from IndexedDB when cacheOnly or when we already have the newest measuredTime
      if (cacheOnly) {
        return (latest && cachedUrl) ? { meta: latest, url: cachedUrl, fromCache: true } : null;
      }

      if (!forceNetwork && latest && cachedUrl) {
        if (knownMeasured && latest.takenAt >= knownMeasured) {
          return { meta: latest, url: cachedUrl, fromCache: true };
        }
        if (!knownMeasured && (Date.now() - latest.savedAt < 5 * 60 * 1000)) {
          return { meta: latest, url: cachedUrl, fromCache: true };
        }
      }

      // Honor HTTP 429 cooldown so CloudFront's 5-min window actually recovers
      if (Date.now() < rateLimitedUntil) {
        return (latest && cachedUrl) ? { meta: latest, url: cachedUrl, fromCache: true, rateLimited: true } : { rateLimited: true };
      }

      const inflightKey = forceNetwork ? `${presetId}:force` : presetId;
      if (inFlight.has(inflightKey)) return inFlight.get(inflightKey);

      const work = enqueueFetch(async () => {
        if (Date.now() < rateLimitedUntil) {
          return (latest && cachedUrl) ? { meta: latest, url: cachedUrl, fromCache: true, rateLimited: true } : { rateLimited: true };
        }
        try {
          const qs = knownMeasured ? `?v=${knownMeasured}` : (forceNetwork ? `?t=${Math.floor(Date.now() / 60000)}` : '');
          const resp = await fetch(`https://weathercam.digitraffic.fi/${encodeURIComponent(presetId)}.jpg${qs}`, {
            mode: 'cors',
            cache: forceNetwork ? 'no-cache' : 'default'
          });
          if (resp.status === 429) {
            rateLimitedUntil = Date.now() + 60 * 1000;
            if (Date.now() - rateLimitNotifiedAt > 30000) {
              rateLimitNotifiedAt = Date.now();
              toast('Digitraffic rate limit — showing saved photos & pausing fetches for 60s');
            }
            return (latest && cachedUrl) ? { meta: latest, url: cachedUrl, fromCache: true, rateLimited: true } : { rateLimited: true };
          }
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const ct = resp.headers.get('Content-Type') || '';
          if (ct && !ct.startsWith('image/')) throw new Error(`Unexpected content-type: ${ct}`);

          const lmHeader = resp.headers.get('Last-Modified');
          const lmMs = lmHeader ? Date.parse(lmHeader) : NaN;
          const takenAt = Number.isFinite(lmMs) ? lmMs : (knownMeasured || Date.now());

          const blob = await resp.blob();
          if (!blob || blob.size < 400) throw new Error('Empty image blob');

          if (takenAt > (state.presetMeasuredTime.get(presetId) || 0)) {
            state.presetMeasuredTime.set(presetId, takenAt);
          }

          const key = `${presetId}|${takenAt}`;
          const meta = {
            key,
            presetId,
            stationId: stationId || presetId.slice(0, 6),
            takenAt,
            savedAt: Date.now(),
            size: blob.size
          };
          await saveRecord(meta, blob);
          const url = objectUrls.get(key);
          return { meta, url, fromCache: false };
        } catch (_) {
          if (latest && cachedUrl) {
            return { meta: latest, url: cachedUrl, fromCache: true, stale: true };
          }
          return null;
        } finally {
          inFlight.delete(inflightKey);
        }
      }, isStillRelevant);

      inFlight.set(inflightKey, work);
      return work;
    }

    async function clearAll() {
      await ready;
      for (const u of objectUrls.values()) URL.revokeObjectURL(u);
      objectUrls.clear();
      memoryBlobs.clear();
      metaByPreset.clear();
      totalCount = 0;
      totalBytes = 0;
      if (db) {
        await new Promise((resolve) => {
          try {
            const tx = db.transaction(['meta', 'blobs'], 'readwrite');
            tx.objectStore('meta').clear();
            tx.objectStore('blobs').clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
          } catch (_) {
            resolve();
          }
        });
      }
      notifyStats();
    }

    return {
      ready,
      loadPreset,
      getHistory,
      getLatestMeta,
      getObjectUrl,
      clearAll,
      onChange: (fn) => listeners.add(fn),
      getStats: () => ({ totalCount, totalBytes })
    };
  })();

  // Bulk fetch exact measuredTime for every Finland weathercam preset (1 tiny gzipped call)
  let measuredTimesSyncPromise = null;
  async function syncMeasuredTimes() {
    const run = (async () => {
      try {
        const resp = await fetch('https://tie.digitraffic.fi/api/weathercam/v1/stations/data', {
          headers: { 'Accept': 'application/json' }
        });
        if (!resp.ok) return false;
        const json = await resp.json();
        let updated = 0;
        for (const st of json.stations || []) {
          for (const pr of st.presets || []) {
            const t = pr.measuredTime ? Date.parse(pr.measuredTime) : NaN;
            if (Number.isFinite(t)) {
              const prev = state.presetMeasuredTime.get(pr.id) || 0;
              if (t > prev) {
                state.presetMeasuredTime.set(pr.id, t);
                updated++;
              }
            }
          }
        }
        if (updated > 0) {
          refreshVisibleMapCards(false);
          if (activeTrafficCam && sheetEl.classList.contains('open')) {
            sheetBodyEl.querySelector('.carousel')?._syncLatest?.();
          }
        }
        return true;
      } catch (_) {
        return false;
      }
    })();
    measuredTimesSyncPromise = run;
    return run;
  }

  const SATELLITE_STYLE = {
    version: 8,
    sources: {
      'esri-sat': {
        type: 'raster',
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
        tileSize: 256,
        attribution: '© Esri, Maxar | Fintraffic Digitraffic (CC 4.0)'
      }
    },
    layers: [{ id: 'esri-sat-layer', type: 'raster', source: 'esri-sat' }]
  };

  const MAP_STYLES = {
    dark: 'https://tiles.openfreemap.org/styles/dark',
    light: 'https://tiles.openfreemap.org/styles/positron',
    sat: SATELLITE_STYLE
  };

  // Helpers
  let toastTimer = null;
  function toast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
  }

  function haversineKm(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, m => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[m]));
  }

  function formatCamShortName(cam) {
    let raw = cam.n || cam.id || '';
    raw = raw.replace(/^(vt|kt|st|mt)\d+[_\s]+/i, '');
    return raw.replace(/_/g, ' ');
  }

  function makeCircleGeoJSON(lon, lat, radiusKm, steps = 72) {
    const coords = [];
    const earthR = 6371;
    const latRad = lat * Math.PI / 180;
    const lonRad = lon * Math.PI / 180;
    const d = radiusKm / earthR;
    for (let i = 0; i <= steps; i++) {
      const brng = (i / steps) * 2 * Math.PI;
      const pLat = Math.asin(Math.sin(latRad) * Math.cos(d) + Math.cos(latRad) * Math.sin(d) * Math.cos(brng));
      const pLon = lonRad + Math.atan2(Math.sin(brng) * Math.sin(d) * Math.cos(latRad), Math.cos(d) - Math.sin(latRad) * Math.sin(pLat));
      coords.push([pLon * 180 / Math.PI, pLat * 180 / Math.PI]);
    }
    return {
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: { type: 'Polygon', coordinates: [coords] }, properties: {} }]
    };
  }

  function getOverlayConfig() {
    const w = window.innerWidth;
    if (w <= 640) return { w: 118, h: 74, stem: 12, padX: 12, padY: 12, maxCards: 6, compact: true };
    if (w <= 1024) return { w: 136, h: 85, stem: 12, padX: 14, padY: 14, maxCards: 10, compact: false };
    return { w: 146, h: 91, stem: 12, padX: 14, padY: 14, maxCards: 12, compact: false };
  }

  // ==========================================================================
  // 1. Initialize MapLibre GL with full Touch Gestures
  // ==========================================================================
  const INITIAL_VIEW = {
    center: [24.94, 60.215],
    zoom: window.innerWidth <= 640 ? 10.2 : 10.6,
    pitch: 46,
    bearing: 10
  };

  const map = new maplibregl.Map({
    container: 'map',
    style: MAP_STYLES.dark,
    center: INITIAL_VIEW.center,
    zoom: INITIAL_VIEW.zoom,
    pitch: INITIAL_VIEW.pitch,
    bearing: INITIAL_VIEW.bearing,
    minZoom: 4,
    maxZoom: 18.5,
    maxPitch: 75,
    antialias: true,
    attributionControl: true,
    touchZoomRotate: true,
    touchPitch: true,
    dragPan: true,
    dragRotate: true,
    doubleClickZoom: true,
    scrollZoom: true
  });

  function sync3DBuildings() {
    if (!map.isStyleLoaded()) return;
    const style = map.getStyle();
    if (!style || !style.sources) return;

    const existingCustom = map.getLayer('3d-buildings-custom');
    const existingLiberty = map.getLayer('building-3d');

    if (!state.enable3D) {
      if (existingCustom) map.setLayoutProperty('3d-buildings-custom', 'visibility', 'none');
      if (existingLiberty) map.setLayoutProperty('building-3d', 'visibility', 'none');
      return;
    }

    if (existingLiberty) {
      map.setLayoutProperty('building-3d', 'visibility', 'visible');
      try { map.setLayerZoomRange('building-3d', 12, 24); } catch (_) {}
      return;
    }

    if (existingCustom) {
      map.setLayoutProperty('3d-buildings-custom', 'visibility', 'visible');
      return;
    }

    if (style.sources.openmaptiles) {
      const isLight = state.basemap === 'light';
      const labelLayer = (style.layers || []).find(l => l.type === 'symbol' && l.layout && l.layout['text-field']);
      map.addLayer({
        id: '3d-buildings-custom',
        source: 'openmaptiles',
        'source-layer': 'building',
        type: 'fill-extrusion',
        minzoom: 11.5,
        filter: ['!', ['has', 'hide_3d']],
        paint: {
          'fill-extrusion-color': isLight ? '#9fb1c8' : '#4a5c78',
          'fill-extrusion-opacity': isLight ? 0.52 : 0.48,
          'fill-extrusion-height': [
            'interpolate', ['linear'], ['zoom'],
            11.5, 0,
            15, ['coalesce', ['get', 'render_height'], 12]
          ],
          'fill-extrusion-base': [
            'interpolate', ['linear'], ['zoom'],
            11.5, 0,
            15, ['coalesce', ['get', 'render_min_height'], 0]
          ]
        }
      }, labelLayer ? labelLayer.id : undefined);
    }
  }

  // ==========================================================================
  // 2. deck.gl LightingEffect + Touch-Adaptive MapboxOverlay
  // ==========================================================================
  const ambientLight = new deck.AmbientLight({ color: [255, 255, 255], intensity: 1.15 });
  const pointLight1 = new deck.PointLight({ color: [160, 235, 255], intensity: 0.9, position: [24.94, 60.20, 80000] });
  const pointLight2 = new deck.PointLight({ color: [255, 190, 220], intensity: 0.75, position: [25.5, 65.0, 90000] });
  const lightingEffect = new deck.LightingEffect({ ambientLight, pointLight1, pointLight2 });

  const columnMaterial = {
    ambient: 0.64,
    diffuse: 0.6,
    shininess: 32,
    specularColor: [51, 51, 51]
  };

  let currentPickingRadius = isCoarseDefault ? 20 : 8;
  const deckOverlay = new deck.MapboxOverlay({
    interleaved: false,
    pickingRadius: currentPickingRadius,
    effects: [lightingEffect],
    layers: []
  });
  map.addControl(deckOverlay);

  function setPointerMode(pointerType) {
    if (!pointerType) return;
    state.lastPointerType = pointerType;
    const desired = pointerType === 'touch' ? 20 : 8;
    if (desired !== currentPickingRadius) {
      currentPickingRadius = desired;
      deckOverlay.setProps({ pickingRadius: desired });
    }
    if (pointerType === 'touch') {
      tooltipEl.classList.remove('show');
      clearHoveredCard();
    }
  }

  // ==========================================================================
  // 3. Desktop Hover Tooltip (with Stored Photo & Capture Timestamp)
  // ==========================================================================
  const tooltipEl = document.getElementById('deck-tooltip');
  let hoveredCardEntry = null;
  let lastCardTapTs = 0;
  let lastDeckClickTs = 0;
  let tooltipReqToken = 0;

  function clearHoveredCard() {
    if (hoveredCardEntry) {
      hoveredCardEntry.el.classList.remove('hovered');
      hoveredCardEntry = null;
    }
  }

  function updateTooltip(info) {
    if (state.lastPointerType === 'touch' || hoveredCardEntry || !info || !info.object) {
      tooltipEl.classList.remove('show');
      if (!hoveredCardEntry) map.getCanvas().style.cursor = '';
      return;
    }

    map.getCanvas().style.cursor = 'pointer';
    const cam = info.object;
    const layerId = info.layer?.id || '';
    const kind = layerId.includes('traffic') ? 'traffic' : layerId.includes('speed') ? 'speed' : 'surv';
    let html = '';

    const token = ++tooltipReqToken;
    if (kind === 'traffic') {
      const pid = cam.p && cam.p[state.presetIndexById[cam.id] || 0];
      const latestMeta = pid ? photoStore.getLatestMeta(pid) : null;
      const knownTime = latestMeta?.takenAt || (pid ? state.presetMeasuredTime.get(pid) : null);
      const histCount = pid ? photoStore.getHistory(pid).length : 0;
      html = `
        <div class="tt-tag" style="color:var(--cyan);">Kelikamera · ${esc(cam.r || cam.id)}</div>
        <div class="tt-title">${esc(formatCamShortName(cam))}</div>
        <div class="tt-sub">${esc(cam.city || 'Finland')} · ${(cam.p || []).length} views${histCount > 1 ? ` · ${histCount} saved` : ''}</div>
        ${pid ? `
          <div class="tt-thumb-wrap">
            <img class="tt-thumb" id="tt-live-img" alt="${esc(cam.n)}" />
            <span class="tt-time" id="tt-live-time">${esc(knownTime ? formatCompactTime(knownTime) : '—')}</span>
          </div>` : ''}
      `;
      if (pid) {
        // Tooltip uses stored cache first so hovering never burns rate limit
        photoStore.loadPreset(pid, cam.id, {
          cacheOnly: true,
          onEarlyCache: (meta, url) => {
            if (token !== tooltipReqToken) return;
            const img = document.getElementById('tt-live-img');
            const tm = document.getElementById('tt-live-time');
            if (img) img.src = url;
            if (tm) tm.textContent = formatCompactTime(meta.takenAt);
          }
        }).then(res => {
          if (token !== tooltipReqToken) return;
          const img = document.getElementById('tt-live-img');
          const tm = document.getElementById('tt-live-time');
          if (res?.url && img) {
            img.src = res.url;
            if (tm && res.meta) tm.textContent = formatCompactTime(res.meta.takenAt);
          } else if (img) {
            img.parentElement.style.display = 'none';
          }
        });
      }
    } else if (kind === 'speed') {
      const isRed = cam.t === 'speed_redlight' || cam.t === 'redlight';
      html = `
        <div class="tt-tag" style="color:${isRed ? 'var(--amber)' : 'var(--rose)'};">${isRed ? 'Speed + Red-Light' : 'Speed Camera'}</div>
        <div class="tt-title">${cam.ms ? `${esc(cam.ms)} km/h` : 'Speed Camera'}${cam.r ? ' · ' + esc(cam.r) : ''}</div>
        <div class="tt-sub">${esc(cam.near || cam.city || 'Finland')}</div>
      `;
    } else {
      html = `
        <div class="tt-tag" style="color:var(--violet);">Surveillance</div>
        <div class="tt-title">${esc(cam.n || 'Camera')}</div>
        <div class="tt-sub">${esc(cam.city || 'Finland')}</div>
      `;
    }

    tooltipEl.innerHTML = html;
    tooltipEl.classList.add('show');

    const pad = 16;
    const tw = tooltipEl.offsetWidth || 230;
    const th = tooltipEl.offsetHeight || 90;
    let tx = info.x + 16;
    let ty = info.y - 16;
    if (tx + tw > window.innerWidth - pad) tx = info.x - tw - 16;
    if (ty + th > window.innerHeight - pad) ty = window.innerHeight - th - pad;
    if (ty < pad) ty = pad;
    tooltipEl.style.left = `${tx}px`;
    tooltipEl.style.top = `${ty}px`;
  }

  function handleDeckClick(info) {
    if (performance.now() - lastCardTapTs < 350) return;
    if (!info || !info.object) return;
    lastDeckClickTs = performance.now();
    closeTopPanels();

    const cam = info.object;
    const layerId = info.layer?.id || '';
    const kind = layerId.includes('traffic') ? 'traffic' : layerId.includes('speed') ? 'speed' : 'surv';
    if (kind === 'traffic') openTrafficSheet(cam);
    else if (kind === 'speed') openSpeedSheet(cam);
    else openSurvSheet(cam);
  }

  // ==========================================================================
  // 4. deck.gl WebGL Layers
  // ==========================================================================
  function updateDeckLayers() {
    const layers = [];
    const zoom = map.getZoom();

    if (state.heatmap && state.filteredSpeed.length) {
      layers.push(new deck.HeatmapLayer({
        id: 'speed-heatmap',
        data: state.filteredSpeed,
        getPosition: d => [d.lon, d.lat],
        getWeight: () => 1,
        radiusPixels: 42,
        intensity: 1.4,
        threshold: 0.08,
        colorRange: [
          [59, 7, 100, 35],
          [134, 25, 143, 120],
          [219, 39, 119, 185],
          [255, 46, 99, 225],
          [255, 140, 40, 245],
          [253, 224, 71, 255]
        ]
      }));
    }

    if (state.scanCenter) {
      const circleGeo = makeCircleGeoJSON(state.scanCenter.lon, state.scanCenter.lat, state.scanCenter.radiusKm);
      layers.push(new deck.GeoJsonLayer({
        id: 'radar-scan-ring',
        data: circleGeo,
        filled: true,
        stroked: true,
        getFillColor: [0, 229, 255, 22],
        getLineColor: [0, 229, 255, 210],
        getLineWidth: 2,
        lineWidthUnits: 'pixels',
        pickable: false
      }));
    }

    if (state.showTraffic && state.filteredTraffic.length) {
      if (state.enable3D) {
        layers.push(new deck.ColumnLayer({
          id: 'traffic-columns-3d',
          data: state.filteredTraffic,
          diskResolution: 10,
          radius: Math.max(24, Math.min(220, 420 / Math.pow(1.32, zoom - 6))),
          extruded: true,
          pickable: true,
          material: columnMaterial,
          elevationScale: zoom < 8 ? 6 : 1.8,
          getPosition: d => [d.lon, d.lat],
          getElevation: d => 45 + Math.min((d.p ? d.p.length : 1), 6) * 28,
          getFillColor: d => d.id === state.selectedTrafficId ? [0, 230, 118, 220] : [0, 229, 255, 145],
          onHover: updateTooltip,
          onClick: handleDeckClick,
          updateTriggers: { getFillColor: [state.selectedTrafficId] }
        }));
      }
      layers.push(new deck.ScatterplotLayer({
        id: 'traffic-pins',
        data: state.filteredTraffic,
        pickable: true,
        stroked: true,
        filled: true,
        radiusUnits: 'pixels',
        getPosition: d => [d.lon, d.lat],
        getRadius: d => d.id === state.selectedTrafficId ? 10 : (zoom >= 10 ? 7.5 : 5.5),
        getFillColor: d => d.id === state.selectedTrafficId ? [0, 230, 118, 220] : [0, 229, 255, 120],
        getLineColor: d => d.id === state.selectedTrafficId ? [255, 255, 255, 255] : [0, 229, 255, 250],
        getLineWidth: 2,
        lineWidthUnits: 'pixels',
        onHover: updateTooltip,
        onClick: handleDeckClick,
        updateTriggers: {
          getRadius: [state.selectedTrafficId, zoom >= 10],
          getFillColor: [state.selectedTrafficId],
          getLineColor: [state.selectedTrafficId]
        }
      }));
    }

    if (state.showSpeed && state.filteredSpeed.length) {
      layers.push(new deck.ScatterplotLayer({
        id: 'speed-pins',
        data: state.filteredSpeed,
        pickable: true,
        billboard: true,
        stroked: true,
        filled: true,
        radiusUnits: 'pixels',
        getPosition: d => [d.lon, d.lat],
        getRadius: d => d.ms ? (zoom >= 9.5 ? 11.5 : 6.5) : 5.5,
        getFillColor: d => {
          if (d.ms) return [255, 213, 0, 248];
          if (d.t === 'speed_redlight' || d.t === 'redlight') return [255, 179, 0, 190];
          return [26, 9, 16, 225];
        },
        getLineColor: d => (d.t === 'speed_redlight' || d.t === 'redlight') ? [255, 179, 0, 255] : [225, 29, 72, 255],
        getLineWidth: d => d.ms ? 2.5 : 1.8,
        lineWidthUnits: 'pixels',
        onHover: updateTooltip,
        onClick: handleDeckClick,
        updateTriggers: { getRadius: [zoom >= 9.5] }
      }));
      if (zoom >= 9.5) {
        layers.push(new deck.TextLayer({
          id: 'speed-limit-labels',
          data: state.filteredSpeed.filter(d => !!d.ms),
          billboard: true,
          getPosition: d => [d.lon, d.lat],
          getText: d => String(d.ms),
          getSize: 10,
          getColor: [15, 15, 20, 255],
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          fontWeight: 800,
          pickable: false
        }));
      }
    }

    if (state.showSurv && state.filteredSurv.length) {
      layers.push(new deck.ScatterplotLayer({
        id: 'surv-pins',
        data: state.filteredSurv,
        pickable: true,
        billboard: true,
        stroked: true,
        filled: true,
        radiusUnits: 'pixels',
        getPosition: d => [d.lon, d.lat],
        getRadius: 6.5,
        getFillColor: [64, 34, 118, 215],
        getLineColor: [179, 136, 255, 255],
        getLineWidth: 2,
        lineWidthUnits: 'pixels',
        onHover: updateTooltip,
        onClick: handleDeckClick
      }));
    }

    if (state.userLocation) {
      const loc = [state.userLocation];
      layers.push(new deck.ScatterplotLayer({
        id: 'user-location-halo',
        data: loc,
        billboard: true,
        filled: true,
        stroked: false,
        radiusUnits: 'pixels',
        getPosition: d => [d.lon, d.lat],
        getRadius: 20,
        getFillColor: [0, 174, 255, 55],
        pickable: false
      }));
      layers.push(new deck.ScatterplotLayer({
        id: 'user-location-dot',
        data: loc,
        billboard: true,
        filled: true,
        stroked: true,
        radiusUnits: 'pixels',
        getPosition: d => [d.lon, d.lat],
        getRadius: 7.5,
        getFillColor: [0, 174, 255, 255],
        getLineColor: [255, 255, 255, 255],
        getLineWidth: 3,
        lineWidthUnits: 'pixels',
        pickable: false
      }));
    }

    deckOverlay.setProps({ layers });
  }

  // ==========================================================================
  // 5. Non-Blocking Live Camera Picture Overlay Engine (Backed by PhotoStore)
  // ==========================================================================
  const overlayLayerEl = document.getElementById('cam-overlay-layer');
  const activeCardNodes = new Map(); // cam.id -> { el, inner, img, counterEl, timeEl, cam, pid, loadSeq, ts, compact, zIndex }
  let overlayRaf = null;

  function scheduleOverlaySync() {
    if (overlayRaf) return;
    overlayRaf = requestAnimationFrame(() => {
      overlayRaf = null;
      syncLiveCamOverlays();
    });
  }

  function clearAllOverlayCards() {
    clearHoveredCard();
    for (const entry of activeCardNodes.values()) entry.el.remove();
    activeCardNodes.clear();
  }

  let settledFetchTimer = null;
  function scheduleSettledCardFetches(delayMs = 360) {
    clearTimeout(settledFetchTimer);
    settledFetchTimer = setTimeout(async () => {
      if (measuredTimesSyncPromise) {
        await Promise.race([measuredTimesSyncPromise, new Promise(r => setTimeout(r, 2000))]);
      }
      refreshVisibleMapCards(false);
    }, delayMs);
  }

  function loadCardImage(entry, pid, { forceNetwork = false, cacheOnly = false } = {}) {
    const seq = ++entry.loadSeq;
    entry.pid = pid;
    entry.ts = state.picCacheTs;

    const existing = photoStore.getLatestMeta(pid);
    const knownTime = existing?.takenAt || state.presetMeasuredTime.get(pid);
    if (entry.timeEl && knownTime) {
      entry.timeEl.textContent = formatCompactTime(knownTime);
    }

    photoStore.loadPreset(pid, entry.cam.id, {
      forceNetwork,
      cacheOnly,
      isStillRelevant: () => activeCardNodes.get(entry.cam.id) === entry && entry.pid === pid,
      onEarlyCache: (meta, url) => {
        if (entry.loadSeq !== seq) return;
        if (entry.img.src !== url) entry.img.src = url;
        entry.img.classList.add('loaded');
        if (entry.timeEl) entry.timeEl.textContent = formatCompactTime(meta.takenAt);
      }
    }).then((res) => {
      if (!res || entry.loadSeq !== seq) return;
      if (res.url && entry.img.src !== res.url) {
        entry.img.src = res.url;
      }
      if (entry.timeEl && res.meta?.takenAt) {
        entry.timeEl.textContent = formatCompactTime(res.meta.takenAt);
      }
    });
  }

  function refreshVisibleMapCards(forceNetwork = false) {
    for (const entry of activeCardNodes.values()) {
      const presets = entry.cam.p || [];
      const idx = state.presetIndexById[entry.cam.id] || 0;
      const pid = presets[idx] || presets[0];
      if (pid) loadCardImage(entry, pid, { forceNetwork, cacheOnly: false });
    }
  }

  function createLiveCamCard(cam, cfg) {
    const el = document.createElement('div');
    el.className = `live-cam-card${cfg.compact ? ' compact' : ''}`;
    el.dataset.id = cam.id;

    const presets = cam.p || [];
    const idx = state.presetIndexById[cam.id] || 0;
    const pid = presets[idx] || presets[0];
    const roadTag = cam.r || cam.id;
    const shortName = formatCamShortName(cam);

    el.innerHTML = `
      <div class="live-cam-inner">
        <div class="live-cam-img-box">
          <img alt="${esc(cam.n)}" loading="eager" decoding="async" />
          <div class="live-cam-top">
            <span class="live-pill"><span class="live-dot"></span>${esc(roadTag)}</span>
            ${presets.length > 1 ? `<span class="preset-pill">${idx + 1}/${presets.length} ↻</span>` : ''}
          </div>
          <div class="live-cam-cap">
            <span class="live-cam-name">${esc(shortName)}</span>
            <span class="live-cam-time"></span>
          </div>
        </div>
      </div>
      <div class="live-cam-stem"></div>
    `;

    const inner = el.querySelector('.live-cam-inner');
    const img = el.querySelector('img');
    const counterEl = el.querySelector('.preset-pill');
    const timeEl = el.querySelector('.live-cam-time');
    img.addEventListener('load', () => img.classList.add('loaded'));
    img.addEventListener('error', () => { img.style.opacity = '0.25'; });

    overlayLayerEl.appendChild(el);
    const entry = { el, inner, img, counterEl, timeEl, cam, pid, loadSeq: 0, ts: state.picCacheTs, compact: cfg.compact, zIndex: 50 };
    // Render instantly from IndexedDB cache; network fetch fires only after map settles!
    if (pid) {
      loadCardImage(entry, pid, { cacheOnly: true });
      scheduleSettledCardFetches(360);
    }
    return entry;
  }

  function cycleCardPreset(entry, dir = 1) {
    const presets = entry.cam.p || [];
    if (presets.length <= 1) return;
    const cur = state.presetIndexById[entry.cam.id] || 0;
    const next = (cur + dir + presets.length) % presets.length;
    state.presetIndexById[entry.cam.id] = next;
    const nextPid = presets[next];
    if (entry.counterEl) entry.counterEl.textContent = `${next + 1}/${presets.length} ↻`;
    entry.img.classList.remove('loaded');
    loadCardImage(entry, nextPid, { forceNetwork: false, cacheOnly: false });
    entry.el.classList.add('pulse');
    setTimeout(() => entry.el.classList.remove('pulse'), 180);
  }

  function hitTestLiveCard(clientX, clientY) {
    if (!activeCardNodes.size) return null;
    const sorted = Array.from(activeCardNodes.values()).sort((a, b) => b.zIndex - a.zIndex);
    for (const entry of sorted) {
      const r = entry.inner.getBoundingClientRect();
      if (clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom) {
        const hasMulti = (entry.cam.p?.length || 0) > 1;
        const hitPreset = hasMulti && clientX >= r.right - 46 && clientY <= r.top + 42;
        return { entry, hitPreset };
      }
    }
    return null;
  }

  function syncLiveCamOverlays() {
    if (!state.showLiveOverlay || !state.showTraffic || !state.filteredTraffic.length) {
      if (activeCardNodes.size) clearAllOverlayCards();
      return;
    }

    const cfg = getOverlayConfig();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const placedRects = [];
    const addObstacle = (el, pad = 8) => {
      if (!el || el.hidden) return;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        placedRects.push({
          left: r.left - pad,
          right: r.right + pad,
          top: r.top - pad,
          bottom: r.bottom + pad
        });
      }
    };
    addObstacle(document.getElementById('topbar'), 10);
    addObstacle(document.getElementById('map-controls'), 10);
    const sheetElRef = document.getElementById('sheet');
    if (sheetElRef.classList.contains('open')) addObstacle(sheetElRef, 10);

    const safeLeft = 10;
    const safeRight = vw - 10;
    const safeTop = 10;
    const safeBottom = vh - 16;

    const bounds = map.getBounds();
    const minLon = bounds.getWest() - 0.15;
    const maxLon = bounds.getEast() + 0.15;
    const minLat = bounds.getSouth() - 0.10;
    const maxLat = bounds.getNorth() + 0.10;

    const candidates = [];
    for (const c of state.filteredTraffic) {
      if (!c.p || !c.p.length) continue;
      if (c.lon < minLon || c.lon > maxLon || c.lat < minLat || c.lat > maxLat) continue;
      const pt = map.project([c.lon, c.lat]);
      if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
      const cardLeft = pt.x - cfg.w / 2;
      const cardRight = pt.x + cfg.w / 2;
      const cardTop = pt.y - cfg.h - cfg.stem;
      const cardBottom = pt.y;
      if (cardLeft < safeLeft || cardRight > safeRight || cardTop < safeTop || cardBottom > safeBottom) continue;

      const prio = (c.id === state.selectedTrafficId) ? 1e7 : (c._prio || 0);
      candidates.push({ c, x: pt.x, y: pt.y, prio });
    }

    candidates.sort((a, b) => b.prio - a.prio);

    const chosen = [];
    const halfW = cfg.w / 2 + cfg.padX / 2;
    const fullH = cfg.h + cfg.stem + cfg.padY;

    for (const item of candidates) {
      if (chosen.length >= cfg.maxCards) break;
      const rLeft = item.x - halfW;
      const rRight = item.x + halfW;
      const rTop = item.y - fullH;
      const rBottom = item.y + 4;

      let overlaps = false;
      for (let i = 0; i < placedRects.length; i++) {
        const p = placedRects[i];
        if (rLeft < p.right && rRight > p.left && rTop < p.bottom && rBottom > p.top) {
          overlaps = true;
          break;
        }
      }
      if (!overlaps) {
        placedRects.push({ left: rLeft, right: rRight, top: rTop, bottom: rBottom });
        chosen.push(item);
      }
    }

    const chosenIds = new Set(chosen.map(item => item.c.id));
    for (const [id, entry] of activeCardNodes.entries()) {
      if (!chosenIds.has(id)) {
        if (hoveredCardEntry === entry) hoveredCardEntry = null;
        entry.el.remove();
        activeCardNodes.delete(id);
      }
    }

    for (const item of chosen) {
      const { c, x, y } = item;
      let entry = activeCardNodes.get(c.id);
      if (!entry) {
        entry = createLiveCamCard(c, cfg);
        activeCardNodes.set(c.id, entry);
      } else {
        if (entry.compact !== cfg.compact) {
          entry.el.classList.toggle('compact', cfg.compact);
          entry.compact = cfg.compact;
        }
        const idx = state.presetIndexById[c.id] || 0;
        const pid = c.p[idx] || c.p[0];
        if (entry.pid !== pid) {
          loadCardImage(entry, pid, { cacheOnly: true });
          scheduleSettledCardFetches(360);
        } else if (entry.ts !== state.picCacheTs) {
          loadCardImage(entry, pid, { forceNetwork: false, cacheOnly: false });
        }
        if (entry.counterEl) {
          entry.counterEl.textContent = `${idx + 1}/${c.p.length} ↻`;
        }
      }
      const isSelected = c.id === state.selectedTrafficId;
      entry.el.classList.toggle('selected', isSelected);
      entry.zIndex = isSelected ? 750 : Math.round(50 + y * 0.25);
      entry.el.style.zIndex = String(entry.zIndex);
      entry.el.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) translate(-50%, -100%)`;
    }
  }

  // ==========================================================================
  // 6. Unified Pointer/Touch Map Controller
  // ==========================================================================
  const mapEl = document.getElementById('map');
  const longPressRing = document.getElementById('longpress-ring');
  const activePointers = new Map();
  let tapState = null;
  let longPressDelayTimer = null;
  let longPressFireTimer = null;

  function cancelLongPress() {
    clearTimeout(longPressDelayTimer);
    clearTimeout(longPressFireTimer);
    longPressDelayTimer = null;
    longPressFireTimer = null;
    longPressRing.classList.remove('charging');
  }

  mapEl.addEventListener('pointerdown', (e) => {
    setPointerMode(e.pointerType);
    clearHoveredCard();
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activePointers.size > 1) {
      if (tapState) tapState.multi = true;
      cancelLongPress();
      return;
    }

    if (e.button === 2) return;

    const cardHit = hitTestLiveCard(e.clientX, e.clientY);
    tapState = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      t: performance.now(),
      type: e.pointerType,
      moved: false,
      multi: false,
      longPressFired: false
    };

    if (e.pointerType === 'touch' && !cardHit) {
      const startX = e.clientX;
      const startY = e.clientY;
      longPressDelayTimer = setTimeout(() => {
        if (!tapState || tapState.moved || tapState.multi) return;
        longPressRing.style.setProperty('--lx', `${startX}px`);
        longPressRing.style.setProperty('--ly', `${startY}px`);
        longPressRing.style.transform = `translate3d(${startX}px, ${startY}px, 0) scale(0.35)`;
        void longPressRing.offsetWidth;
        longPressRing.classList.add('charging');
      }, 150);

      longPressFireTimer = setTimeout(() => {
        if (!tapState || tapState.moved || tapState.multi) return;
        tapState.longPressFired = true;
        cancelLongPress();
        navigator.vibrate?.(16);
        const rect = mapEl.getBoundingClientRect();
        const lngLat = map.unproject([startX - rect.left, startY - rect.top]);
        closeTopPanels();
        scanRadius(lngLat.lat, lngLat.lng, 15);
      }, 620);
    }
  });

  mapEl.addEventListener('pointermove', (e) => {
    if (activePointers.has(e.pointerId)) {
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (tapState && tapState.id === e.pointerId && !tapState.moved) {
        if (Math.hypot(e.clientX - tapState.x, e.clientY - tapState.y) > 10) {
          tapState.moved = true;
          cancelLongPress();
        }
      }
      return;
    }

    if (e.pointerType === 'mouse' && e.buttons === 0) {
      setPointerMode('mouse');
      const hit = hitTestLiveCard(e.clientX, e.clientY);
      if (hit) {
        if (hoveredCardEntry && hoveredCardEntry !== hit.entry) {
          hoveredCardEntry.el.classList.remove('hovered');
        }
        hoveredCardEntry = hit.entry;
        hoveredCardEntry.el.classList.add('hovered');
        tooltipEl.classList.remove('show');
        map.getCanvas().style.cursor = 'pointer';
      } else if (hoveredCardEntry) {
        clearHoveredCard();
        map.getCanvas().style.cursor = '';
      }
    }
  });

  mapEl.addEventListener('pointerup', (e) => {
    activePointers.delete(e.pointerId);
    cancelLongPress();

    if (tapState && tapState.id === e.pointerId) {
      const elapsed = performance.now() - tapState.t;
      const isCleanTap = !tapState.multi && !tapState.moved && !tapState.longPressFired && elapsed < 450;
      const tsRef = tapState;
      tapState = null;

      if (isCleanTap) {
        const hit = hitTestLiveCard(e.clientX, e.clientY);
        if (hit) {
          lastCardTapTs = performance.now();
          closeTopPanels();
          if (hit.hitPreset) {
            cycleCardPreset(hit.entry, 1);
          } else {
            openTrafficSheet(hit.entry.cam);
          }
          return;
        }
        setTimeout(() => {
          if (performance.now() - lastDeckClickTs > 90 && performance.now() - lastCardTapTs > 90 && !tsRef.longPressFired) {
            closeTopPanels();
          }
        }, 45);
      }
    }
  });

  mapEl.addEventListener('pointercancel', (e) => {
    activePointers.delete(e.pointerId);
    cancelLongPress();
    if (tapState && tapState.id === e.pointerId) tapState = null;
  });

  mapEl.addEventListener('pointerleave', () => {
    clearHoveredCard();
  });

  mapEl.addEventListener('dblclick', (e) => {
    if (hitTestLiveCard(e.clientX, e.clientY)) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);

  let rightDownPos = null;
  mapEl.addEventListener('mousedown', (e) => {
    if (e.button === 2) rightDownPos = { x: e.clientX, y: e.clientY };
  });
  map.on('contextmenu', (e) => {
    if (state.lastPointerType === 'touch') return;
    if (rightDownPos) {
      const dist = Math.hypot(e.originalEvent.clientX - rightDownPos.x, e.originalEvent.clientY - rightDownPos.y);
      rightDownPos = null;
      if (dist > 6) return;
    }
    closeTopPanels();
    scanRadius(e.lngLat.lat, e.lngLat.lng, 15);
  });

  // ==========================================================================
  // 7. Filtering & Search
  // ==========================================================================
  function matchesSpeedLimit(cam) {
    const f = state.speedFilter;
    if (f === 'all') return true;
    const v = parseInt(cam.ms || '', 10);
    if (f === 'low') return !isNaN(v) && v <= 50;
    return v === parseInt(f, 10);
  }

  function matchesSearch(haystack) {
    if (!state.search) return true;
    const terms = state.search.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const h = haystack.toLowerCase();
    return terms.every(t => h.includes(t));
  }

  function rebuildLayers() {
    state.filteredTraffic = state.showTraffic
      ? state.data.traffic.filter(c => matchesSearch(`${c.id} ${c.n} ${c.r || ''} ${c.city || ''} kelikamera traffic`))
      : [];

    state.filteredSpeed = state.showSpeed
      ? state.data.speed.filter(c => matchesSpeedLimit(c) && matchesSearch(`${c.id} ${c.n || ''} ${c.ms || ''} ${c.r || ''} ${c.city || ''} ${c.near || ''} peltipoliisi speed`))
      : [];

    state.filteredSurv = state.showSurv
      ? state.data.surveillance.filter(c => matchesSearch(`${c.id} ${c.n || ''} ${c.op || ''} ${c.city || ''} ${c.near || ''} surveillance`))
      : [];

    updateDeckLayers();
    scheduleOverlaySync();

    const statsEl = document.getElementById('opt-stats');
    if (statsEl) {
      statsEl.textContent = `${state.filteredTraffic.length} traffic · ${state.filteredSpeed.length} speed`;
    }
    renderSearchResults();
  }

  let currentSearchMatches = [];
  function renderSearchResults() {
    const q = state.search.trim();
    const quickCities = document.getElementById('quick-cities');
    const resultsWrap = document.getElementById('results-wrap');
    const listEl = document.getElementById('results-list');
    const cntEl = document.getElementById('match-count');

    if (!q) {
      quickCities.hidden = false;
      resultsWrap.hidden = true;
      currentSearchMatches = [];
      return;
    }

    quickCities.hidden = true;
    resultsWrap.hidden = false;

    const combined = [
      ...state.filteredTraffic.map(c => ({ kind: 'traffic', cam: c, label: formatCamShortName(c), sub: c.r || c.city || c.id })),
      ...state.filteredSpeed.map(c => ({ kind: 'speed', cam: c, label: c.n || (c.near ? `Near ${c.near}` : `Speed Cam ${c.city || ''}`), sub: `${c.ms ? c.ms + ' km/h' : 'Speed'}` })),
      ...state.filteredSurv.map(c => ({ kind: 'surv', cam: c, label: c.n || 'Surveillance', sub: c.city || 'Camera' }))
    ];
    currentSearchMatches = combined.slice(0, 40);
    cntEl.textContent = `${combined.length}`;

    if (!combined.length) {
      listEl.innerHTML = `<div style="padding:12px;color:var(--muted);font-size:13px;text-align:center;">No cameras match "${esc(q)}"</div>`;
      return;
    }

    listEl.innerHTML = currentSearchMatches.map((item, idx) => {
      const dotCls = item.kind === 'traffic' ? 'cyan' : item.kind === 'speed' ? 'rose' : 'violet';
      return `<div class="res-item" data-search-idx="${idx}">
        <div class="res-left"><span class="dot ${dotCls}"></span><span class="res-name">${esc(item.label)}</span></div>
        <span class="res-sub">${esc(item.sub)}</span>
      </div>`;
    }).join('');
  }

  function jumpToMatch(it) {
    if (!it) return;
    closeTopPanels();
    map.flyTo({ center: [it.cam.lon, it.cam.lat], zoom: 13, pitch: state.enable3D ? 48 : 0, duration: 750 });
    if (it.kind === 'traffic') openTrafficSheet(it.cam);
    else if (it.kind === 'speed') openSpeedSheet(it.cam);
    else openSurvSheet(it.cam);
  }

  document.getElementById('results-list').addEventListener('click', (e) => {
    const row = e.target.closest('[data-search-idx]');
    if (!row) return;
    jumpToMatch(currentSearchMatches[parseInt(row.dataset.searchIdx, 10)]);
  });

  // ==========================================================================
  // 8. Camera Sheet (Draggable Mobile Bottom Sheet + Carousel + History Strip)
  // ==========================================================================
  const sheetEl = document.getElementById('sheet');
  const sheetBodyEl = document.getElementById('sheet-body');
  let activeTrafficCam = null;

  function openSheet(badge, badgeColor, title, sub, bodyHtml) {
    const b = document.getElementById('sheet-badge');
    b.textContent = badge;
    b.style.color = badgeColor;
    b.style.borderColor = badgeColor;
    document.getElementById('sheet-title').textContent = title;
    document.getElementById('sheet-sub').textContent = sub;
    sheetBodyEl.innerHTML = bodyHtml;
    sheetBodyEl.scrollTop = 0;
    sheetEl.style.transform = '';
    sheetEl.classList.remove('dragging');
    sheetEl.classList.add('open');
    setTimeout(scheduleOverlaySync, 60);
    setTimeout(scheduleOverlaySync, 320);
  }

  function closeSheet() {
    sheetEl.classList.remove('open', 'dragging');
    sheetEl.style.transform = '';
    activeTrafficCam = null;
    if (state.selectedTrafficId) {
      state.selectedTrafficId = null;
      updateDeckLayers();
    }
    setTimeout(scheduleOverlaySync, 280);
  }

  // Mobile Bottom Sheet Drag-to-Dismiss
  let sheetDrag = null;
  function startSheetDrag(e) {
    if (window.innerWidth > 760 || !sheetEl.classList.contains('open')) return;
    if (e.target.closest('.carousel, .history-strip, button, a')) return;
    const isHeader = !!e.target.closest('.sheet-handle-bar, .sheet-header');
    if (!isHeader && sheetBodyEl.scrollTop > 0) return;

    const pt = e.touches ? e.touches[0] : e;
    sheetDrag = {
      startY: pt.clientY,
      startX: pt.clientX,
      lastY: pt.clientY,
      lastT: performance.now(),
      vy: 0,
      dy: 0,
      locked: isHeader
    };
  }

  function moveSheetDrag(e) {
    if (!sheetDrag) return;
    const pt = e.touches ? e.touches[0] : e;
    const dx = pt.clientX - sheetDrag.startX;
    const dy = pt.clientY - sheetDrag.startY;

    if (!sheetDrag.locked) {
      if (dy > 8 && Math.abs(dy) > Math.abs(dx) * 1.2) {
        sheetDrag.locked = true;
      } else if (Math.abs(dx) > 8 || dy < -8) {
        sheetDrag = null;
        return;
      } else {
        return;
      }
    }

    if (e.cancelable) e.preventDefault();
    const now = performance.now();
    const dt = Math.max(1, now - sheetDrag.lastT);
    sheetDrag.vy = (pt.clientY - sheetDrag.lastY) / dt;
    sheetDrag.lastY = pt.clientY;
    sheetDrag.lastT = now;

    const clampedDy = dy < 0 ? dy * 0.18 : dy;
    sheetDrag.dy = clampedDy;
    sheetEl.classList.add('dragging');
    sheetEl.style.transform = `translate3d(0, ${clampedDy}px, 0)`;
  }

  function endSheetDrag() {
    if (!sheetDrag) return;
    const { dy, vy, locked } = sheetDrag;
    sheetDrag = null;
    sheetEl.classList.remove('dragging');
    if (!locked) return;

    if (dy > 105 || (dy > 35 && vy > 0.5)) {
      closeSheet();
    } else {
      sheetEl.style.transform = '';
    }
  }

  sheetEl.addEventListener('touchstart', startSheetDrag, { passive: true });
  sheetEl.addEventListener('touchmove', moveSheetDrag, { passive: false });
  sheetEl.addEventListener('touchend', endSheetDrag);
  sheetEl.addEventListener('touchcancel', endSheetDrag);

  function copyCoords(lat, lon) {
    const txt = `${lat}, ${lon}`;
    navigator.clipboard?.writeText(txt).then(() => toast(`Copied ${txt}`)).catch(() => toast(txt));
  }

  // Swipeable Carousel + Stored Previous Pictures Filmstrip
  function bindSheetCarousel(cam) {
    const carousel = sheetBodyEl.querySelector('.carousel');
    if (!carousel) return;
    const track = carousel.querySelector('.carousel-track');
    const slideImgs = Array.from(carousel.querySelectorAll('.carousel-slide img'));
    const dots = Array.from(sheetBodyEl.querySelectorAll('.carousel-dot'));
    const countEl = carousel.querySelector('.carousel-count');
    const captionEl = carousel.querySelector('.carousel-caption');
    const timePillEl = carousel.querySelector('.carousel-time-pill');
    const histBlockEl = sheetBodyEl.querySelector('.history-block');
    const histCountEl = sheetBodyEl.querySelector('.history-count-label');
    const histRelEl = sheetBodyEl.querySelector('.history-rel-label');
    const histStripEl = sheetBodyEl.querySelector('.history-strip');

    const presets = cam.p || [];
    let idx = Math.min(state.presetIndexById[cam.id] || 0, Math.max(0, presets.length - 1));
    // Track which stored snapshot key is currently selected per preset (null = latest)
    const selectedHistKeyByPreset = new Map();
    const slideMeta = new Array(presets.length).fill(null);

    function getPresetName(i) {
      const detail = state.stationCache[cam.id];
      const pr = detail?.properties?.presets?.find(p => p.id === presets[i]);
      return pr?.presentationName || `View ${i + 1}`;
    }

    function updateTimeOverlay() {
      const pid = presets[idx];
      const hist = photoStore.getHistory(pid);
      const selectedKey = selectedHistKeyByPreset.get(pid);
      const activeRec = (selectedKey ? hist.find(h => h.key === selectedKey) : hist[0]) || slideMeta[idx];
      const isArchive = !!(selectedKey && hist[0] && selectedKey !== hist[0].key);
      const takenAt = activeRec?.takenAt || state.presetMeasuredTime.get(pid);

      if (timePillEl) {
        timePillEl.classList.toggle('archive', isArchive);
        if (takenAt) {
          timePillEl.textContent = isArchive
            ? `ARCHIVE · ${formatFullTime(takenAt)}`
            : `● ${formatFullTime(takenAt)}`;
        } else {
          timePillEl.textContent = '● Loading...';
        }
      }
      if (histRelEl) {
        histRelEl.textContent = takenAt ? formatRelativeTime(takenAt) : '';
      }
    }

    let histRenderToken = 0;
    async function renderHistoryStrip() {
      if (!histStripEl || !histBlockEl) return;
      const pid = presets[idx];
      const hist = photoStore.getHistory(pid);
      const token = ++histRenderToken;

      if (!hist.length) {
        histBlockEl.hidden = true;
        return;
      }

      histBlockEl.hidden = false;
      if (histCountEl) {
        histCountEl.textContent = hist.length === 1
          ? 'Saved · 1 photo'
          : `Saved history · ${hist.length} photos`;
      }

      const selectedKey = selectedHistKeyByPreset.get(pid) || hist[0].key;
      const latestKey = hist[0].key;

      // Resolve blob URLs for stored snapshots
      const urls = await Promise.all(hist.map(h => photoStore.getObjectUrl(h.key)));
      if (token !== histRenderToken) return;

      histStripEl.innerHTML = hist.map((h, i) => {
        const active = h.key === selectedKey;
        const isArch = h.key !== latestKey;
        const u = urls[i];
        return `<button class="hist-thumb${active ? ' active' : ''}${isArch ? ' archive' : ''}" data-hist-key="${esc(h.key)}" type="button" title="${esc(formatFullTime(h.takenAt, true))}">
          ${u ? `<img src="${u}" alt="${esc(formatFullTime(h.takenAt))}" loading="lazy" />` : ''}
          <span class="hist-thumb-time">${esc(formatCompactTime(h.takenAt))}</span>
        </button>`;
      }).join('');
    }

    async function selectHistoryKey(pid, key) {
      const hist = photoStore.getHistory(pid);
      const rec = hist.find(h => h.key === key);
      if (!rec) return;
      const isLatest = hist[0] && hist[0].key === key;
      selectedHistKeyByPreset.set(pid, isLatest ? null : key);
      const url = await photoStore.getObjectUrl(key);
      const slideIdx = presets.indexOf(pid);
      if (slideIdx >= 0 && slideImgs[slideIdx] && url) {
        slideImgs[slideIdx].src = url;
        slideMeta[slideIdx] = rec;
      }
      updateTimeOverlay();
      renderHistoryStrip();
    }

    histStripEl?.addEventListener('click', (e) => {
      const thumb = e.target.closest('[data-hist-key]');
      if (!thumb) return;
      selectHistoryKey(presets[idx], thumb.dataset.histKey);
    });

    function loadSlide(i, forceNetwork = false) {
      const pid = presets[i];
      const imgEl = slideImgs[i];
      if (!pid || !imgEl) return;
      photoStore.loadPreset(pid, cam.id, {
        forceNetwork,
        onEarlyCache: (meta, url) => {
          if (!selectedHistKeyByPreset.get(pid)) {
            imgEl.src = url;
            slideMeta[i] = meta;
            if (i === idx) {
              updateTimeOverlay();
              renderHistoryStrip();
            }
          }
        }
      }).then((res) => {
        if (!res || activeTrafficCam?.id !== cam.id) return;
        if (!selectedHistKeyByPreset.get(pid)) {
          if (res.url) imgEl.src = res.url;
          slideMeta[i] = res.meta;
        }
        if (i === idx) {
          updateTimeOverlay();
          renderHistoryStrip();
        }
      });
    }

    function goTo(nextIdx, animate = true) {
      if (!presets.length) return;
      idx = Math.max(0, Math.min(presets.length - 1, nextIdx));
      state.presetIndexById[cam.id] = idx;
      track.classList.toggle('dragging', !animate);
      track.style.transform = `translate3d(${-idx * 100}%, 0, 0)`;
      if (countEl) countEl.textContent = `${idx + 1} / ${presets.length}`;
      if (captionEl) captionEl.textContent = getPresetName(idx);
      dots.forEach((d, i) => d.classList.toggle('active', i === idx));
      // Lazy-load ONLY the angle the user is viewing (zero wasted fetches!)
      loadSlide(idx, false);
      updateTimeOverlay();
      renderHistoryStrip();
      scheduleOverlaySync();
    }

    // Load only active angle on open; sibling angles load lazily when swiped to
    goTo(idx, false);

    carousel._updateCaption = () => {
      if (captionEl) captionEl.textContent = getPresetName(idx);
    };
    carousel._refreshAll = async () => {
      selectedHistKeyByPreset.clear();
      const synced = await syncMeasuredTimes();
      loadSlide(idx, !synced);
    };
    carousel._syncLatest = () => {
      loadSlide(idx, false);
    };

    carousel.querySelector('.carousel-arrow.prev')?.addEventListener('click', (e) => {
      e.stopPropagation();
      goTo((idx - 1 + presets.length) % presets.length);
    });
    carousel.querySelector('.carousel-arrow.next')?.addEventListener('click', (e) => {
      e.stopPropagation();
      goTo((idx + 1) % presets.length);
    });
    dots.forEach((dot, i) => dot.addEventListener('click', () => goTo(i)));

    // Touch horizontal swipe for carousel
    let swipe = null;
    let lastSwipeTs = 0;
    carousel.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      swipe = {
        startX: e.touches[0].clientX,
        startY: e.touches[0].clientY,
        dx: 0,
        axis: null,
        width: carousel.offsetWidth || 320
      };
    }, { passive: true });

    carousel.addEventListener('touchmove', (e) => {
      if (!swipe || e.touches.length !== 1) return;
      const dx = e.touches[0].clientX - swipe.startX;
      const dy = e.touches[0].clientY - swipe.startY;
      if (!swipe.axis) {
        if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy)) swipe.axis = 'x';
        else if (Math.abs(dy) > 8) swipe.axis = 'y';
        else return;
      }
      if (swipe.axis !== 'x') return;
      if (presets.length <= 1) return;
      if (e.cancelable) e.preventDefault();
      swipe.dx = dx;
      lastSwipeTs = performance.now();
      const damp = ((idx === 0 && dx > 0) || (idx === presets.length - 1 && dx < 0)) ? 0.25 : 1;
      const pct = (-idx * 100) + ((dx * damp) / swipe.width) * 100;
      track.classList.add('dragging');
      track.style.transform = `translate3d(${pct}%, 0, 0)`;
    }, { passive: false });

    carousel.addEventListener('touchend', () => {
      if (!swipe) return;
      const { dx, axis, width } = swipe;
      swipe = null;
      if (axis === 'x' && presets.length > 1) {
        lastSwipeTs = performance.now();
        if (dx < -Math.min(55, width * 0.18) && idx < presets.length - 1) goTo(idx + 1);
        else if (dx > Math.min(55, width * 0.18) && idx > 0) goTo(idx - 1);
        else goTo(idx);
      }
    });

    // Tap slide -> open fullscreen touch Lightbox (supports both Angles & Saved History modes!)
    carousel.addEventListener('click', (e) => {
      if (e.target.closest('.carousel-arrow')) return;
      if (performance.now() - lastSwipeTs < 350) return;
      const pid = presets[idx];
      const hist = photoStore.getHistory(pid);
      const selectedKey = selectedHistKeyByPreset.get(pid);
      const viewingArchive = !!(selectedKey && hist[0] && selectedKey !== hist[0].key);
      const startMode = (viewingArchive || (presets.length === 1 && hist.length > 1)) ? 'history' : 'angles';
      const startHistIdx = selectedKey ? Math.max(0, hist.findIndex(h => h.key === selectedKey)) : 0;
      openCameraLightbox(cam, idx, getPresetName, startMode, startHistIdx);
    });
  }

  async function openTrafficSheet(cam) {
    activeTrafficCam = cam;
    state.selectedTrafficId = cam.id;
    updateDeckLayers();
    scheduleOverlaySync();

    const presets = cam.p || [];
    const nearSpeed = state.data.speed
      .map(s => ({ s, d: haversineKm(cam.lat, cam.lon, s.lat, s.lon) }))
      .filter(x => x.d <= 12)
      .sort((a, b) => a.d - b.d)
      .slice(0, 3);

    const slidesHtml = presets.map(pid => `
      <div class="carousel-slide">
        <img alt="${esc(pid)}" />
      </div>
    `).join('');

    const carouselHtml = presets.length ? `
      <div class="carousel">
        <div class="carousel-top-bar">
          <span class="carousel-time-pill">● Loading...</span>
        </div>
        <div class="carousel-track">${slidesHtml}</div>
        ${presets.length > 1 ? `
          <button class="carousel-arrow prev" type="button" aria-label="Previous view">‹</button>
          <button class="carousel-arrow next" type="button" aria-label="Next view">›</button>
        ` : ''}
        <div class="carousel-overlay-bar">
          <span class="carousel-caption">View 1</span>
          <span class="carousel-count">1 / ${presets.length}</span>
        </div>
      </div>
      ${presets.length > 1 ? `
        <div class="carousel-dots">
          ${presets.map((_, i) => `<button class="carousel-dot${i === 0 ? ' active' : ''}" type="button" aria-label="View ${i + 1}"></button>`).join('')}
        </div>
      ` : ''}
      <div class="history-block" hidden>
        <div class="panel-label" style="margin-bottom:2px;">
          <span class="history-count-label">Saved history</span>
          <span class="history-rel-label mono-accent"></span>
        </div>
        <div class="history-strip"></div>
      </div>
    ` : '';

    const nearHtml = nearSpeed.length ? `
      <div>
        <div class="panel-label">Speed cameras nearby</div>
        <div class="results-list">
          ${nearSpeed.map(x => `
            <div class="res-item" data-jump-speed="${x.s.id}">
              <div class="res-left"><span class="dot rose"></span><span class="res-name">${esc(x.s.ms ? x.s.ms + ' km/h' : 'Speed Camera')}${x.s.dir ? ' · ' + esc(x.s.dir) : ''}</span></div>
              <span class="res-sub">${x.d.toFixed(1)} km</span>
            </div>
          `).join('')}
        </div>
      </div>` : '';

    const html = `
      ${carouselHtml}
      <div class="btn-row-3">
        <button class="btn primary" data-action="refresh-pics" type="button">↻ Refresh</button>
        <a class="btn" target="_blank" rel="noopener" href="https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${cam.lat},${cam.lon}">Street ↗</a>
        <button class="btn" data-copy-lat="${cam.lat}" data-copy-lon="${cam.lon}" type="button">Copy GPS</button>
      </div>
      ${nearHtml}
    `;

    openSheet(
      cam.r ? `KELIKAMERA · ${cam.r}` : 'KELIKAMERA',
      'var(--cyan)',
      formatCamShortName(cam),
      `${cam.city || 'Finland'} · ${cam.id}`,
      html
    );
    bindSheetCarousel(cam);

    // Fetch exact per-station metadata & measuredTime from Digitraffic
    try {
      let detail = state.stationCache[cam.id];
      if (!detail) {
        const resp = await fetch(`https://tie.digitraffic.fi/api/weathercam/v1/stations/${cam.id}`, {
          headers: { 'Accept': 'application/json' }
        });
        if (resp.ok) {
          detail = await resp.json();
          state.stationCache[cam.id] = detail;
        }
      }
      if (detail?.properties && activeTrafficCam?.id === cam.id) {
        const p = detail.properties;
        const fiName = p.names?.fi || p.names?.en;
        const muni = p.municipality || cam.city || '';
        if (fiName) document.getElementById('sheet-title').textContent = fiName;
        if (muni) document.getElementById('sheet-sub').textContent = `${muni} · ${cam.id}`;
        sheetBodyEl.querySelector('.carousel')?._updateCaption?.();
      }
    } catch (_) { /* silent fallback */ }
  }

  function openSpeedSheet(cam) {
    activeTrafficCam = null;
    state.selectedTrafficId = null;
    updateDeckLayers();

    const isRed = cam.t === 'speed_redlight' || cam.t === 'redlight';
    const typeLabel = cam.t === 'speed_redlight' ? 'Speed + Red-Light' : (cam.t === 'redlight' ? 'Red-Light Camera' : 'Speed Camera');
    const nearTraffic = state.data.traffic
      .map(t => ({ t, d: haversineKm(cam.lat, cam.lon, t.lat, t.lon) }))
      .sort((a, b) => a.d - b.d)[0];

    const nearPid = nearTraffic && nearTraffic.d <= 20 ? nearTraffic.t.p?.[0] : null;
    const nearCamHtml = nearPid ? `
      <div>
        <div class="panel-label">Nearest live road cam (${nearTraffic.d.toFixed(1)} km)</div>
        <div class="mini-cam-card" data-jump-traffic="${esc(nearTraffic.t.id)}">
          <div class="mini-cam-img-wrap">
            <img id="speed-near-cam-img" alt="${esc(nearTraffic.t.n)}" />
            <span class="mini-cam-time" id="speed-near-cam-time">—</span>
          </div>
          <div class="mini-cam-meta">
            <span>${esc(formatCamShortName(nearTraffic.t))}</span>
            <span>Open →</span>
          </div>
        </div>
      </div>` : '';

    const html = `
      <div class="speed-sign-hero">
        <div class="fi-sign ${cam.ms ? '' : 'unknown'}">${cam.ms ? esc(cam.ms) : '?!'}</div>
        <div>
          <div style="font-size:15px;font-weight:700;">${esc(typeLabel)}</div>
          <div style="font-size:13px;color:var(--muted);margin-top:3px;">
            ${cam.ms ? `Limit <strong style="color:#fff;">${esc(cam.ms)} km/h</strong>` : 'Speed limit not tagged'}
            ${cam.dir ? ` · ${esc(cam.dir)}` : ''}
          </div>
        </div>
      </div>
      <div class="info-strip">
        ${cam.r || cam.near ? `<span class="info-tag">Road <strong>${esc(cam.r || cam.near)}</strong></span>` : ''}
        <span class="info-tag">GPS <strong>${cam.lat}, ${cam.lon}</strong></span>
      </div>
      <div class="btn-row-3">
        <a class="btn primary" target="_blank" rel="noopener" href="https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${cam.lat},${cam.lon}">Street ↗</a>
        <a class="btn" target="_blank" rel="noopener" href="https://www.google.com/maps/search/?api=1&query=${cam.lat},${cam.lon}">Maps ↗</a>
        <button class="btn" data-copy-lat="${cam.lat}" data-copy-lon="${cam.lon}" type="button">Copy GPS</button>
      </div>
      ${nearCamHtml}
    `;

    openSheet(
      isRed ? 'SPEED + RED-LIGHT' : 'PELTIPOLIISI',
      isRed ? 'var(--amber)' : 'var(--rose)',
      cam.n || (cam.near ? `Near ${cam.near}` : 'Speed Camera'),
      `${cam.city || 'Finland'}${cam.cd != null ? ` · ${cam.cd} km` : ''}`,
      html
    );

    if (nearPid) {
      photoStore.loadPreset(nearPid, nearTraffic.t.id, {
        onEarlyCache: (meta, url) => {
          const img = document.getElementById('speed-near-cam-img');
          const tm = document.getElementById('speed-near-cam-time');
          if (img) img.src = url;
          if (tm) tm.textContent = formatFullTime(meta.takenAt);
        }
      }).then((res) => {
        if (!res) return;
        const img = document.getElementById('speed-near-cam-img');
        const tm = document.getElementById('speed-near-cam-time');
        if (img && res.url) img.src = res.url;
        if (tm && res.meta?.takenAt) tm.textContent = formatFullTime(res.meta.takenAt);
      });
    }
  }

  function openSurvSheet(cam) {
    activeTrafficCam = null;
    state.selectedTrafficId = null;
    updateDeckLayers();

    const html = `
      <div class="info-strip">
        ${cam.op ? `<span class="info-tag">Operator <strong>${esc(cam.op)}</strong></span>` : ''}
        <span class="info-tag">GPS <strong>${cam.lat}, ${cam.lon}</strong></span>
      </div>
      <div class="btn-row">
        <a class="btn primary" target="_blank" rel="noopener" href="https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${cam.lat},${cam.lon}">Street View ↗</a>
        <a class="btn" target="_blank" rel="noopener" href="https://www.openstreetmap.org/node/${cam.id}">OpenStreetMap ↗</a>
      </div>
    `;
    openSheet('SURVEILLANCE', 'var(--violet)', cam.n || 'Traffic Surveillance', `${cam.city || 'Finland'}`, html);
  }

  function scanRadius(lat, lon, radiusKm = 15) {
    activeTrafficCam = null;
    state.scanCenter = { lat, lon, radiusKm };
    updateDeckLayers();

    const nearT = state.data.traffic.map(c => ({ c, d: haversineKm(lat, lon, c.lat, c.lon) })).filter(x => x.d <= radiusKm).sort((a, b) => a.d - b.d);
    const nearS = state.data.speed.map(c => ({ c, d: haversineKm(lat, lon, c.lat, c.lon) })).filter(x => x.d <= radiusKm).sort((a, b) => a.d - b.d);

    const html = `
      <div class="btn-row">
        <div class="info-tag" style="text-align:center;padding:10px;"><strong style="color:var(--cyan);font-size:15px;">${nearT.length}</strong> Traffic</div>
        <div class="info-tag" style="text-align:center;padding:10px;"><strong style="color:var(--rose);font-size:15px;">${nearS.length}</strong> Speed</div>
      </div>
      <button class="btn danger" data-action="clear-scan" type="button">× Clear scan circle</button>
      ${nearS.length ? `
        <div>
          <div class="panel-label">Speed cameras (${nearS.length})</div>
          <div class="results-list">
            ${nearS.slice(0, 20).map(x => `
              <div class="res-item" data-jump-speed="${x.c.id}">
                <div class="res-left"><span class="dot rose"></span><span class="res-name">${esc(x.c.ms ? x.c.ms + ' km/h' : 'Speed Cam')} · ${esc(x.c.near || x.c.city || '')}</span></div>
                <span class="res-sub">${x.d.toFixed(1)} km</span>
              </div>`).join('')}
          </div>
        </div>` : ''}
      ${nearT.length ? `
        <div>
          <div class="panel-label">Traffic cameras (${nearT.length})</div>
          <div class="results-list">
            ${nearT.slice(0, 20).map(x => `
              <div class="res-item" data-jump-traffic="${esc(x.c.id)}">
                <div class="res-left"><span class="dot cyan"></span><span class="res-name">${esc(formatCamShortName(x.c))}</span></div>
                <span class="res-sub">${x.d.toFixed(1)} km</span>
              </div>`).join('')}
          </div>
        </div>` : ''}
    `;

    openSheet('NEARBY RADAR', 'var(--green)', `Within ${radiusKm} km`, `${lat.toFixed(4)}, ${lon.toFixed(4)}`, html);
  }

  sheetBodyEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action], [data-copy-lat], [data-jump-speed], [data-jump-traffic]');
    if (!btn) return;

    if (btn.dataset.action === 'refresh-pics') {
      state.picCacheTs = Date.now();
      sheetBodyEl.querySelector('.carousel')?._refreshAll?.();
      refreshVisibleMapCards(true);
      toast('Refreshing & saving latest photos...');
    } else if (btn.dataset.action === 'clear-scan') {
      state.scanCenter = null;
      updateDeckLayers();
      closeSheet();
    } else if (btn.dataset.copyLat) {
      copyCoords(btn.dataset.copyLat, btn.dataset.copyLon);
    } else if (btn.dataset.jumpSpeed) {
      const c = state.data.speed.find(x => String(x.id) === btn.dataset.jumpSpeed);
      if (c) {
        map.flyTo({ center: [c.lon, c.lat], zoom: 14, pitch: state.enable3D ? 48 : 0, duration: 700 });
        openSpeedSheet(c);
      }
    } else if (btn.dataset.jumpTraffic) {
      const c = state.data.traffic.find(x => String(x.id) === btn.dataset.jumpTraffic);
      if (c) {
        map.flyTo({ center: [c.lon, c.lat], zoom: 13, pitch: state.enable3D ? 48 : 0, duration: 700 });
        openTrafficSheet(c);
      }
    }
  });

  // ==========================================================================
  // 9. Touch-Zoomable & Swipeable Fullscreen Lightbox (Angles + History Modes)
  // ==========================================================================
  const lbEl = document.getElementById('lightbox');
  const lbStage = document.getElementById('lb-stage');
  const lbImg = document.getElementById('lightbox-img');
  const lbCap = document.getElementById('lightbox-cap');
  const lbTime = document.getElementById('lightbox-time');
  const lbCounter = document.getElementById('lb-counter');
  const lbModeBtn = document.getElementById('lb-mode-btn');
  const lbDots = document.getElementById('lb-dots');
  const lbPrev = document.getElementById('lb-prev');
  const lbNext = document.getElementById('lb-next');

  const lb = {
    cam: null,
    getPresetName: null,
    mode: 'angles', // 'angles' | 'history'
    angleIdx: 0,
    histIdx: 0,
    items: [], // { pid, key?, takenAt, caption, isArchive }
    idx: 0,
    scale: 1,
    tx: 0,
    ty: 0,
    pointers: new Map(),
    pinchStartDist: 0,
    pinchStartScale: 1,
    dragStartX: 0,
    dragStartY: 0,
    startTx: 0,
    startTy: 0,
    lastTapTs: 0,
    gestureMode: null,
    renderSeq: 0
  };

  function applyLbTransform(animate = false) {
    lbImg.style.transition = animate ? 'transform 0.22s cubic-bezier(0.22, 1, 0.36, 1)' : 'none';
    lbImg.style.transform = `translate3d(${lb.tx}px, ${lb.ty}px, 0) scale(${lb.scale})`;
  }

  function resetLbZoom(animate = false) {
    lb.scale = 1;
    lb.tx = 0;
    lb.ty = 0;
    lbEl.style.background = '';
    applyLbTransform(animate);
  }

  function buildLbItems() {
    if (!lb.cam) return;
    const presets = lb.cam.p || [];
    const nameFn = lb.getPresetName || ((i) => `View ${i + 1}`);
    const baseName = formatCamShortName(lb.cam);

    if (lb.mode === 'history') {
      const pid = presets[lb.angleIdx] || presets[0];
      const hist = photoStore.getHistory(pid);
      lb.items = hist.map((rec, i) => ({
        pid,
        key: rec.key,
        takenAt: rec.takenAt,
        isArchive: i > 0,
        caption: `${baseName} · ${nameFn(lb.angleIdx)} (${pid})`
      }));
      lb.idx = Math.max(0, Math.min(lb.items.length - 1, lb.histIdx));
    } else {
      lb.items = presets.map((pid, i) => {
        const latest = photoStore.getLatestMeta(pid);
        return {
          pid,
          key: latest?.key || null,
          takenAt: latest?.takenAt || state.presetMeasuredTime.get(pid) || null,
          isArchive: false,
          caption: `${baseName} · ${nameFn(i)} (${pid})`
        };
      });
      lb.idx = Math.max(0, Math.min(lb.items.length - 1, lb.angleIdx));
    }
  }

  async function renderLbSlide(forceNetwork = false) {
    const seq = ++lb.renderSeq;
    const item = lb.items[lb.idx];
    if (!item) return;

    resetLbZoom(false);
    lbCap.textContent = item.caption;
    lbPrev.hidden = lb.items.length <= 1;
    lbNext.hidden = lb.items.length <= 1;

    if (lb.mode === 'history') {
      lbCounter.textContent = `${lb.idx + 1} / ${lb.items.length} · HISTORY`;
      const hasMultiAngles = (lb.cam?.p?.length || 0) > 1;
      lbModeBtn.hidden = !hasMultiAngles;
      lbModeBtn.textContent = 'Angles';
    } else {
      lbCounter.textContent = lb.items.length > 1 ? `${lb.idx + 1} / ${lb.items.length}` : 'LIVE';
      const histCount = photoStore.getHistory(item.pid).length;
      lbModeBtn.hidden = histCount <= 1;
      lbModeBtn.textContent = `History (${histCount})`;
    }

    const maxDots = 12;
    lbDots.innerHTML = lb.items.length > 1 && lb.items.length <= maxDots
      ? lb.items.map((_, i) => `<button class="carousel-dot${i === lb.idx ? ' active' : ''}" data-lb-dot="${i}" type="button"></button>`).join('')
      : '';

    const setTimeText = (ms, isArch) => {
      lbTime.classList.toggle('archive', !!isArch);
      if (Number.isFinite(ms)) {
        const rel = formatRelativeTime(ms);
        lbTime.textContent = `${isArch ? 'ARCHIVE · ' : 'TAKEN · '}${formatFullTime(ms, true)}${rel ? ` (${rel})` : ''}`;
      } else {
        lbTime.textContent = '';
      }
    };

    setTimeText(item.takenAt, item.isArchive);

    if (lb.mode === 'history' && item.key && !forceNetwork) {
      const url = await photoStore.getObjectUrl(item.key);
      if (seq === lb.renderSeq && url) lbImg.src = url;
      return;
    }

    const res = await photoStore.loadPreset(item.pid, lb.cam?.id || '', {
      forceNetwork,
      onEarlyCache: (meta, url) => {
        if (seq !== lb.renderSeq) return;
        lbImg.src = url;
        setTimeText(meta.takenAt, false);
      }
    });
    if (seq !== lb.renderSeq || !res) return;
    if (res.url) lbImg.src = res.url;
    if (res.meta?.takenAt) {
      item.takenAt = res.meta.takenAt;
      setTimeText(res.meta.takenAt, false);
    }
    if (lb.mode === 'angles') {
      const histCount = photoStore.getHistory(item.pid).length;
      lbModeBtn.hidden = histCount <= 1;
      lbModeBtn.textContent = `History (${histCount})`;
    }
  }

  function openCameraLightbox(cam, angleIdx, getPresetName, mode = 'angles', histIdx = 0) {
    lb.cam = cam;
    lb.getPresetName = getPresetName;
    lb.angleIdx = angleIdx;
    lb.histIdx = histIdx;
    lb.mode = mode;
    lb.pointers.clear();
    buildLbItems();
    renderLbSlide(false);
    lbEl.classList.add('open');
  }

  function closeLightbox() {
    lbEl.classList.remove('open');
    lb.pointers.clear();
    resetLbZoom(false);
  }

  function stepLb(dir) {
    if (lb.items.length <= 1) return;
    lb.idx = (lb.idx + dir + lb.items.length) % lb.items.length;
    if (lb.mode === 'angles') lb.angleIdx = lb.idx;
    else lb.histIdx = lb.idx;
    renderLbSlide(false);
  }

  lbPrev.addEventListener('click', () => stepLb(-1));
  lbNext.addEventListener('click', () => stepLb(1));
  document.getElementById('lb-close').addEventListener('click', closeLightbox);
  lbModeBtn.addEventListener('click', () => {
    lb.mode = lb.mode === 'angles' ? 'history' : 'angles';
    lb.histIdx = 0;
    buildLbItems();
    renderLbSlide(false);
  });
  document.getElementById('lb-refresh').addEventListener('click', async () => {
    state.picCacheTs = Date.now();
    await syncMeasuredTimes();
    if (lb.mode === 'history') {
      const pid = lb.items[lb.idx]?.pid;
      if (pid) await photoStore.loadPreset(pid, lb.cam?.id || '', { forceNetwork: true });
      lb.histIdx = 0;
      buildLbItems();
      renderLbSlide(false);
    } else {
      renderLbSlide(true);
    }
    toast('Refreshed & archived photo');
  });
  lbDots.addEventListener('click', (e) => {
    const dot = e.target.closest('[data-lb-dot]');
    if (!dot) return;
    lb.idx = parseInt(dot.dataset.lbDot, 10);
    if (lb.mode === 'angles') lb.angleIdx = lb.idx;
    else lb.histIdx = lb.idx;
    renderLbSlide(false);
  });

  // Pointer gestures for Lightbox
  lbStage.addEventListener('pointerdown', (e) => {
    lbStage.setPointerCapture?.(e.pointerId);
    lb.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (lb.pointers.size === 2) {
      const [p1, p2] = Array.from(lb.pointers.values());
      lb.gestureMode = 'pinch';
      lb.pinchStartDist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      lb.pinchStartScale = lb.scale;
    } else if (lb.pointers.size === 1) {
      lb.gestureMode = null;
      lb.dragStartX = e.clientX;
      lb.dragStartY = e.clientY;
      lb.startTx = lb.tx;
      lb.startTy = lb.ty;
    }
  });

  lbStage.addEventListener('pointermove', (e) => {
    if (!lb.pointers.has(e.pointerId)) return;
    lb.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (lb.pointers.size === 2) {
      const [p1, p2] = Array.from(lb.pointers.values());
      const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      if (lb.pinchStartDist > 0) {
        lb.scale = Math.max(1, Math.min(4, lb.pinchStartScale * (dist / lb.pinchStartDist)));
        if (lb.scale === 1) { lb.tx = 0; lb.ty = 0; }
        applyLbTransform(false);
      }
      return;
    }

    if (lb.pointers.size === 1) {
      const dx = e.clientX - lb.dragStartX;
      const dy = e.clientY - lb.dragStartY;

      if (lb.scale > 1.02) {
        lb.gestureMode = 'pan';
        const maxPanX = (lbImg.offsetWidth * (lb.scale - 1)) / 2 + 40;
        const maxPanY = (lbImg.offsetHeight * (lb.scale - 1)) / 2 + 40;
        lb.tx = Math.max(-maxPanX, Math.min(maxPanX, lb.startTx + dx));
        lb.ty = Math.max(-maxPanY, Math.min(maxPanY, lb.startTy + dy));
        applyLbTransform(false);
      } else {
        if (!lb.gestureMode && Math.hypot(dx, dy) > 8) {
          lb.gestureMode = Math.abs(dx) > Math.abs(dy) ? 'swipe-x' : 'dismiss-y';
        }
        if (lb.gestureMode === 'swipe-x' && lb.items.length > 1) {
          lb.tx = dx;
          lb.ty = 0;
          applyLbTransform(false);
        } else if (lb.gestureMode === 'dismiss-y') {
          lb.tx = dx * 0.25;
          lb.ty = dy;
          const fade = Math.max(0.35, 0.96 - Math.abs(dy) / 500);
          lbEl.style.background = `rgba(4, 6, 10, ${fade.toFixed(2)})`;
          applyLbTransform(false);
        }
      }
    }
  });

  lbStage.addEventListener('pointerup', (e) => {
    const moved = Math.hypot(e.clientX - lb.dragStartX, e.clientY - lb.dragStartY);
    lb.pointers.delete(e.pointerId);

    if (lb.pointers.size === 1) {
      const [rem] = Array.from(lb.pointers.values());
      lb.dragStartX = rem.x;
      lb.dragStartY = rem.y;
      lb.startTx = lb.tx;
      lb.startTy = lb.ty;
      lb.gestureMode = lb.scale > 1.02 ? 'pan' : null;
      return;
    }

    if (lb.pointers.size === 0) {
      if (lb.gestureMode === 'swipe-x' && lb.items.length > 1) {
        if (lb.tx < -60) stepLb(1);
        else if (lb.tx > 60) stepLb(-1);
        else resetLbZoom(true);
      } else if (lb.gestureMode === 'dismiss-y') {
        if (Math.abs(lb.ty) > 100) closeLightbox();
        else resetLbZoom(true);
      } else if (!lb.gestureMode && moved < 10) {
        const now = performance.now();
        if (e.target === lbImg && now - lb.lastTapTs < 300) {
          lb.lastTapTs = 0;
          if (lb.scale > 1.1) {
            resetLbZoom(true);
          } else {
            lb.scale = 2.4;
            const rect = lbImg.getBoundingClientRect();
            lb.tx = (rect.left + rect.width / 2 - e.clientX) * 1.1;
            lb.ty = (rect.top + rect.height / 2 - e.clientY) * 1.1;
            applyLbTransform(true);
          }
        } else {
          lb.lastTapTs = now;
          if (e.target === lbStage && lb.scale <= 1.02) closeLightbox();
        }
      }
      lb.gestureMode = null;
    }
  });

  lbStage.addEventListener('wheel', (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.14 : 0.88;
    lb.scale = Math.max(1, Math.min(4, lb.scale * factor));
    if (lb.scale <= 1.02) {
      lb.scale = 1;
      lb.tx = 0;
      lb.ty = 0;
    }
    applyLbTransform(false);
  }, { passive: false });

  lbStage.addEventListener('pointercancel', (e) => {
    lb.pointers.delete(e.pointerId);
    if (lb.pointers.size === 0) resetLbZoom(true);
  });

  // ==========================================================================
  // 10. Live Refresh, Geolocation & Compact Exports
  // ==========================================================================
  async function liveRefresh() {
    toast('Refreshing live cameras...');
    let updatedT = false;
    try {
      const r = await fetch('https://tie.digitraffic.fi/api/weathercam/v1/stations', { headers: { 'Accept': 'application/json' } });
      if (r.ok) {
        const geo = await r.json();
        if (geo.features?.length) {
          state.data.traffic = geo.features.map(f => {
            const p = f.properties;
            const coords = f.geometry.coordinates;
            const m = (p.name || '').match(/^([a-zA-Z]{2,3}\d+)/);
            const presets = (p.presets || []).filter(x => x.inCollection !== false).map(x => x.id);
            return {
              id: p.id, n: p.name || p.id, r: m ? m[1].toUpperCase() : '',
              lat: +coords[1].toFixed(5), lon: +coords[0].toFixed(5),
              p: presets, st: p.collectionStatus, u: p.dataUpdatedTime, city: ''
            };
          });
          assignTrafficPriority(state.data.traffic);
          updatedT = true;
        }
      }
    } catch (e) { console.warn('Digitraffic refresh failed:', e); }

    const synced = await syncMeasuredTimes();
    state.picCacheTs = Date.now();
    rebuildLayers();
    refreshVisibleMapCards(!synced);
    toast(updatedT ? 'Checked latest cameras & archived new photos' : 'Checked for new photos');
  }

  function locateUser() {
    if (!navigator.geolocation) {
      toast('Geolocation not supported on this device');
      return;
    }
    const btn = document.getElementById('ctrl-locate');
    toast('Finding your location...');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        state.userLocation = {
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
          acc: pos.coords.accuracy
        };
        btn.classList.add('active');
        updateDeckLayers();
        map.flyTo({
          center: [pos.coords.longitude, pos.coords.latitude],
          zoom: 12.2,
          pitch: state.enable3D ? 46 : 0,
          duration: 900
        });
      },
      () => toast('Could not get your location'),
      { enableHighAccuracy: true, timeout: 10000 }
    );
  }

  function downloadBlob(content, filename, mime) {
    const blob = new Blob([content], { type: mime });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast(`Downloaded ${filename}`);
  }

  function exportGeoJSON() {
    const features = [
      ...state.filteredTraffic.map(c => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [c.lon, c.lat] },
        properties: { category: 'traffic_camera', id: c.id, name: c.n, road: c.r, city: c.city, presets: c.p }
      })),
      ...state.filteredSpeed.map(c => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [c.lon, c.lat] },
        properties: { category: c.t, osm_id: c.id, maxspeed: c.ms || null, direction: c.dir || null, city: c.city }
      }))
    ];
    downloadBlob(JSON.stringify({ type: 'FeatureCollection', features }, null, 2), 'kelikamerakartta.geojson', 'application/geo+json');
  }

  function exportGPX() {
    const wpts = [
      ...state.filteredSpeed.map(c => `  <wpt lat="${c.lat}" lon="${c.lon}"><name>${esc((c.ms ? c.ms + ' km/h ' : '') + 'SpeedCam')}</name><type>speed_camera</type></wpt>`),
      ...state.filteredTraffic.map(c => `  <wpt lat="${c.lat}" lon="${c.lon}"><name>${esc(c.n)}</name><type>traffic_camera</type></wpt>`)
    ].join('\n');
    downloadBlob(`<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Kelikamerakartta">\n${wpts}\n</gpx>`, 'kelikamerakartta.gpx', 'application/gpx+xml');
  }

  // ==========================================================================
  // 11. Map & Minimal UI Wiring
  // ==========================================================================
  const compassBtn = document.getElementById('ctrl-compass');
  const compassArrow = document.getElementById('compass-arrow');
  const searchInput = document.getElementById('search-input');
  const searchClear = document.getElementById('search-clear');
  const searchPanel = document.getElementById('search-panel');
  const optionsPopover = document.getElementById('options-popover');
  const optionsBtn = document.getElementById('btn-options');

  function closeTopPanels() {
    searchPanel.hidden = true;
    optionsPopover.hidden = true;
    optionsBtn.classList.remove('active');
    optionsBtn.setAttribute('aria-expanded', 'false');
    if (document.activeElement === searchInput) searchInput.blur();
    scheduleOverlaySync();
  }

  function syncHudFromCamera() {
    const bearing = map.getBearing();
    const pitch = map.getPitch();
    compassArrow.style.transform = `rotate(${-bearing}deg)`;
    compassBtn.classList.toggle('hidden-ctrl', Math.abs(bearing) < 2);

    if (pitch > 12 && !state.enable3D) {
      state.enable3D = true;
      document.getElementById('pill-3d').classList.add('active');
      document.getElementById('pill-3d').setAttribute('aria-pressed', 'true');
      sync3DBuildings();
      updateDeckLayers();
    }
  }

  let lastDeckZoomBucket = Math.floor(INITIAL_VIEW.zoom);
  map.on('movestart', () => {
    clearHoveredCard();
    clearTimeout(settledFetchTimer);
  });
  map.on('move', () => {
    syncHudFromCamera();
    scheduleOverlaySync();
    const zb = Math.floor(map.getZoom());
    if (zb !== lastDeckZoomBucket) {
      lastDeckZoomBucket = zb;
      updateDeckLayers();
    }
  });
  map.on('moveend', () => scheduleSettledCardFetches(320));
  map.on('resize', scheduleOverlaySync);
  map.on('style.load', () => {
    sync3DBuildings();
    updateDeckLayers();
    scheduleOverlaySync();
  });
  map.on('load', () => {
    sync3DBuildings();
    rebuildLayers();
    syncHudFromCamera();
    document.getElementById('loading-banner').classList.add('hidden');
  });

  // Search bar interactions
  let searchDebounce = null;
  searchInput.addEventListener('focus', () => {
    optionsPopover.hidden = true;
    optionsBtn.classList.remove('active');
    optionsBtn.setAttribute('aria-expanded', 'false');
    searchPanel.hidden = false;
    renderSearchResults();
  });
  searchInput.addEventListener('input', () => {
    searchClear.classList.toggle('show', !!searchInput.value);
    searchPanel.hidden = false;
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => {
      state.search = searchInput.value;
      rebuildLayers();
    }, 140);
  });
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && currentSearchMatches.length) {
      e.preventDefault();
      jumpToMatch(currentSearchMatches[0]);
    }
  });
  searchClear.addEventListener('click', () => {
    searchInput.value = '';
    searchClear.classList.remove('show');
    state.search = '';
    rebuildLayers();
    searchInput.focus();
  });

  document.querySelectorAll('#city-chips .chip').forEach(btn => {
    btn.addEventListener('click', () => {
      closeTopPanels();
      map.flyTo({
        center: [parseFloat(btn.dataset.lon), parseFloat(btn.dataset.lat)],
        zoom: parseFloat(btn.dataset.z),
        pitch: state.enable3D ? parseFloat(btn.dataset.pitch || '45') : 0,
        bearing: state.enable3D ? parseFloat(btn.dataset.bearing || '0') : 0,
        duration: 900
      });
    });
  });

  optionsBtn.addEventListener('click', () => {
    const opening = optionsPopover.hidden;
    closeTopPanels();
    if (opening) {
      optionsPopover.hidden = false;
      optionsBtn.classList.add('active');
      optionsBtn.setAttribute('aria-expanded', 'true');
    }
  });

  // Two-tap safe archive clear (no clunky browser confirm popup)
  let clearArmedTimer = null;
  const clearArchiveBtn = document.getElementById('btn-clear-archive');
  clearArchiveBtn.addEventListener('click', async () => {
    if (!clearArchiveBtn.dataset.armed) {
      clearArchiveBtn.dataset.armed = '1';
      clearArchiveBtn.textContent = 'Tap again to clear';
      clearTimeout(clearArmedTimer);
      clearArmedTimer = setTimeout(() => {
        delete clearArchiveBtn.dataset.armed;
        clearArchiveBtn.textContent = 'Clear archive';
      }, 3200);
      return;
    }
    clearTimeout(clearArmedTimer);
    delete clearArchiveBtn.dataset.armed;
    clearArchiveBtn.textContent = 'Clear archive';
    await photoStore.clearAll();
    if (activeTrafficCam && sheetEl.classList.contains('open')) openTrafficSheet(activeTrafficCam);
    toast('Cleared saved photo archive');
  });

  // Quick Filter Pills
  function wirePill(id, prop, onToggle) {
    const el = document.getElementById(id);
    el.addEventListener('click', () => {
      state[prop] = !state[prop];
      el.classList.toggle('active', state[prop]);
      el.setAttribute('aria-pressed', String(state[prop]));
      if (onToggle) onToggle();
      else rebuildLayers();
    });
  }
  wirePill('pill-photos', 'showLiveOverlay', () => scheduleOverlaySync());
  wirePill('pill-traffic', 'showTraffic');
  wirePill('pill-speed', 'showSpeed');
  wirePill('pill-3d', 'enable3D', () => {
    sync3DBuildings();
    updateDeckLayers();
    map.easeTo({ pitch: state.enable3D ? 46 : 0, bearing: state.enable3D ? 10 : 0, duration: 500 });
  });

  // Options Popover Controls
  document.querySelectorAll('#basemap-seg .seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#basemap-seg .seg-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.basemap = btn.dataset.bm;
      map.setStyle(MAP_STYLES[state.basemap]);
    });
  });

  document.querySelectorAll('#speed-chips .chip').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#speed-chips .chip').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.speedFilter = btn.dataset.ms;
      rebuildLayers();
    });
  });

  function wireOptSwitch(id, prop) {
    const el = document.getElementById(id);
    const toggle = () => {
      state[prop] = !state[prop];
      el.classList.toggle('active', state[prop]);
      el.setAttribute('aria-checked', String(state[prop]));
      rebuildLayers();
    };
    el.addEventListener('click', toggle);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
    });
  }
  wireOptSwitch('tog-surv', 'showSurv');
  wireOptSwitch('tog-heat', 'heatmap');

  document.getElementById('btn-sync').addEventListener('click', () => {
    closeTopPanels();
    liveRefresh();
  });
  document.getElementById('btn-scan').addEventListener('click', () => {
    closeTopPanels();
    const c = map.getCenter();
    scanRadius(c.lat, c.lng, 15);
  });
  document.getElementById('exp-geojson').addEventListener('click', exportGeoJSON);
  document.getElementById('exp-gpx').addEventListener('click', exportGPX);

  // Floating Map Controls
  compassBtn.addEventListener('click', () => map.easeTo({ bearing: 0, duration: 420 }));
  document.getElementById('ctrl-locate').addEventListener('click', locateUser);
  document.getElementById('ctrl-zoom-in').addEventListener('click', () => map.zoomIn({ duration: 280 }));
  document.getElementById('ctrl-zoom-out').addEventListener('click', () => map.zoomOut({ duration: 280 }));
  document.getElementById('sheet-close').addEventListener('click', closeSheet);

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if (lbEl.classList.contains('open')) {
      if (e.key === 'Escape') closeLightbox();
      else if (e.key === 'ArrowLeft') stepLb(-1);
      else if (e.key === 'ArrowRight') stepLb(1);
      return;
    }
    if (e.key === 'Escape') {
      closeTopPanels();
      closeSheet();
    }
  });

  // Startup: restore IndexedDB archive immediately, check latest measuredTime (1 call),
  // then render cameras (reusing IndexedDB whenever unchanged!)
  photoStore.ready.then(() => {
    syncMeasuredTimes();
    rebuildLayers();
    syncHudFromCamera();
  });

  // Auto-check & archive new pictures every 5 minutes
  setInterval(async () => {
    if (document.visibilityState === 'visible') {
      await syncMeasuredTimes();
      if (state.showLiveOverlay) {
        state.picCacheTs = Date.now();
        refreshVisibleMapCards(false);
      }
    }
  }, 5 * 60 * 1000);
})();
