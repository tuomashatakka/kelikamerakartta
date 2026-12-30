/* ============================================================================
 * Finland Traffic & Speed Cameras 3D Map
 * deck.gl WebGL + MapLibre GL 3D Buildings + Live Fintraffic Picture Overlays
 * ============================================================================ */

(() => {
  const BUNDLE = window.BUNDLE || { traffic: [], speed: [], surveillance: [] };

  // Precompute deterministic priority for each traffic camera so live photo
  // overlays remain rock-steady while panning and zooming (no flicker).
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

  // Application State
  const state = {
    showLiveOverlay: true,
    overlaySize: 'md', // 'sm' | 'md' | 'lg'
    showTraffic: true,
    showSpeed: true,
    showSurv: true,
    enable3D: true,
    cluster: false,
    heatmap: false,
    speedFilter: 'all',
    search: '',
    basemap: 'dark',
    data: BUNDLE,
    filteredTraffic: [],
    filteredSpeed: [],
    filteredSurv: [],
    scanCenter: null, // { lat, lon, radiusKm }
    selectedTrafficId: null,
    stationCache: {},
    presetIndexById: {}, // cam.id -> currently shown preset idx on map overlay
    picCacheTs: Date.now()
  };

  const OVERLAY_PRESETS = {
    sm: { w: 112, h: 70, stem: 14, padX: 10, padY: 10, maxCards: 30 },
    md: { w: 146, h: 91, stem: 14, padX: 14, padY: 14, maxCards: 20 },
    lg: { w: 192, h: 120, stem: 14, padX: 18, padY: 16, maxCards: 12 }
  };

  // Free Vector / Raster MapLibre Styles (zero API key required)
  const SATELLITE_STYLE = {
    version: 8,
    sources: {
      'esri-sat': {
        type: 'raster',
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
        tileSize: 256,
        attribution: '© Esri, Maxar, Earthstar Geographics | Fintraffic Digitraffic (CC 4.0)'
      }
    },
    layers: [{ id: 'esri-sat-layer', type: 'raster', source: 'esri-sat' }]
  };

  const MAP_STYLES = {
    dark: 'https://tiles.openfreemap.org/styles/dark',
    liberty: 'https://tiles.openfreemap.org/styles/liberty',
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
    toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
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

  // ==========================================================================
  // 1. Initialize MapLibre GL Map (3D tilted perspective like kartta-pysakointi)
  // ==========================================================================
  const INITIAL_VIEW = {
    center: [24.94, 60.215], // Helsinki metro
    zoom: 10.6,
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
    attributionControl: true
  });

  // Add 3D extruded buildings (inspired directly by kartta-pysakointi/src/RootView.js)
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
  // 2. deck.gl LightingEffect + MapboxOverlay (kartta-pysakointi architecture)
  // ==========================================================================
  const ambientLight = new deck.AmbientLight({
    color: [255, 255, 255],
    intensity: 1.15
  });
  const pointLight1 = new deck.PointLight({
    color: [160, 235, 255],
    intensity: 0.9,
    position: [24.94, 60.20, 80000]
  });
  const pointLight2 = new deck.PointLight({
    color: [255, 190, 220],
    intensity: 0.75,
    position: [25.5, 65.0, 90000]
  });
  const lightingEffect = new deck.LightingEffect({ ambientLight, pointLight1, pointLight2 });

  const columnMaterial = {
    ambient: 0.64,
    diffuse: 0.6,
    shininess: 32,
    specularColor: [51, 51, 51]
  };

  const deckOverlay = new deck.MapboxOverlay({
    interleaved: false,
    effects: [lightingEffect],
    layers: []
  });
  map.addControl(deckOverlay);

  // ==========================================================================
  // 3. Supercluster Indices (for WebGL Cluster Markers mode)
  // ==========================================================================
  let scTraffic = null;
  let scSpeed = null;
  let scSurv = null;

  function buildSupercluster(items, kind) {
    const sc = new Supercluster({ radius: 48, maxZoom: 13 });
    sc.load(items.map(item => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [item.lon, item.lat] },
      properties: { kind, item }
    })));
    return sc;
  }

  function queryClusterFeatures(sc) {
    if (!sc) return [];
    const b = map.getBounds();
    const bbox = [
      Math.max(-180, b.getWest() - 1),
      Math.max(-85, b.getSouth() - 1),
      Math.min(180, b.getEast() + 1),
      Math.min(85, b.getNorth() + 1)
    ];
    return sc.getClusters(bbox, Math.floor(map.getZoom()));
  }

  // ==========================================================================
  // 4. deck.gl Hover Tooltip & Click Picking
  // ==========================================================================
  const tooltipEl = document.getElementById('deck-tooltip');

  function updateTooltip(info) {
    if (!info || !info.object) {
      tooltipEl.classList.remove('show');
      map.getCanvas().style.cursor = '';
      return;
    }

    map.getCanvas().style.cursor = 'pointer';
    const obj = info.object;
    let html = '';

    // Clustered Supercluster feature
    if (obj.properties && obj.properties.cluster) {
      const count = obj.properties.point_count_abbreviated || obj.properties.point_count;
      const layerId = info.layer?.id || '';
      const color = layerId.includes('traffic') ? 'var(--cyan)' : layerId.includes('speed') ? 'var(--rose)' : 'var(--violet)';
      const label = layerId.includes('traffic') ? 'Traffic Camera Cluster' : layerId.includes('speed') ? 'Speed Camera Cluster' : 'Surveillance Cluster';
      html = `
        <div class="tt-tag" style="color:${color};">${label}</div>
        <div class="tt-title">${count} cameras</div>
        <div class="tt-sub">Click to zoom in</div>
      `;
    } else {
      const cam = obj.properties ? obj.properties.item : obj;
      const kind = obj.properties ? obj.properties.kind : (info.layer?.id.includes('traffic') ? 'traffic' : info.layer?.id.includes('speed') ? 'speed' : 'surv');

      if (kind === 'traffic') {
        const pid = cam.p && cam.p[state.presetIndexById[cam.id] || 0];
        const imgUrl = pid ? `https://weathercam.digitraffic.fi/${esc(pid)}.jpg?t=${state.picCacheTs}` : '';
        html = `
          <div class="tt-tag" style="color:var(--cyan);">Fintraffic Kelikamera · ${esc(cam.r || cam.id)}</div>
          <div class="tt-title">${esc(formatCamShortName(cam))}</div>
          <div class="tt-sub">${esc(cam.city || 'Finland')} · ${(cam.p || []).length} live feeds · Click to inspect</div>
          ${imgUrl ? `<img class="tt-thumb" src="${imgUrl}" alt="${esc(cam.n)}" />` : ''}
        `;
      } else if (kind === 'speed') {
        const isRed = cam.t === 'speed_redlight' || cam.t === 'redlight';
        html = `
          <div class="tt-tag" style="color:${isRed ? 'var(--amber)' : 'var(--rose)'};">${isRed ? 'Speed + Red-Light Camera' : 'Speed Camera · Peltipoliisi'}</div>
          <div class="tt-title">${cam.ms ? `${esc(cam.ms)} km/h` : 'Speed Camera'}${cam.r ? ' · ' + esc(cam.r) : ''}</div>
          <div class="tt-sub">${esc(cam.near || cam.city || 'Finland')}${cam.dir ? ' · ' + esc(cam.dir) : ''}</div>
        `;
      } else {
        html = `
          <div class="tt-tag" style="color:var(--violet);">Traffic Surveillance</div>
          <div class="tt-title">${esc(cam.n || 'Surveillance Camera')}</div>
          <div class="tt-sub">${esc(cam.city || 'Finland')}</div>
        `;
      }
    }

    tooltipEl.innerHTML = html;
    tooltipEl.classList.add('show');

    const pad = 16;
    const tw = tooltipEl.offsetWidth || 240;
    const th = tooltipEl.offsetHeight || 100;
    let tx = info.x + 18;
    let ty = info.y - 16;
    if (tx + tw > window.innerWidth - pad) tx = info.x - tw - 18;
    if (ty + th > window.innerHeight - pad) ty = window.innerHeight - th - pad;
    if (ty < pad) ty = pad;
    tooltipEl.style.left = `${tx}px`;
    tooltipEl.style.top = `${ty}px`;
  }

  function handleDeckClick(info) {
    if (!info || !info.object) return;
    const obj = info.object;
    const layerId = info.layer?.id || '';

    if (obj.properties && obj.properties.cluster) {
      const sc = layerId.includes('traffic') ? scTraffic : layerId.includes('speed') ? scSpeed : scSurv;
      const expZoom = sc ? Math.min(sc.getClusterExpansionZoom(obj.properties.cluster_id), 15) : map.getZoom() + 2;
      map.flyTo({ center: obj.geometry.coordinates, zoom: expZoom, duration: 650 });
      return;
    }

    const cam = obj.properties ? obj.properties.item : obj;
    const kind = obj.properties ? obj.properties.kind : (layerId.includes('traffic') ? 'traffic' : layerId.includes('speed') ? 'speed' : 'surv');
    if (kind === 'traffic') openTrafficInspector(cam);
    else if (kind === 'speed') openSpeedInspector(cam);
    else openSurvInspector(cam);
  }

  // ==========================================================================
  // 5. Build & Update deck.gl WebGL Layers
  // ==========================================================================
  function updateDeckLayers() {
    const layers = [];
    const zoom = map.getZoom();

    // 1. Speed Camera Density Heatmap (WebGL GPU HeatmapLayer)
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

    // 2. Radius Scan Circle (15 km radar)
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

    // 3. Traffic / Weather Cameras (3D Columns + Glowing Beacons / Clusters)
    if (state.showTraffic && state.filteredTraffic.length) {
      if (state.cluster) {
        const feats = queryClusterFeatures(scTraffic);
        layers.push(new deck.ScatterplotLayer({
          id: 'traffic-clusters',
          data: feats,
          pickable: true,
          billboard: true,
          stroked: true,
          filled: true,
          radiusUnits: 'pixels',
          getPosition: d => d.geometry.coordinates,
          getRadius: d => d.properties.cluster ? Math.min(25, 13 + Math.log2(d.properties.point_count) * 2.2) : 7,
          getFillColor: d => d.properties.cluster ? [8, 32, 46, 220] : [0, 229, 255, 200],
          getLineColor: [0, 229, 255, 255],
          getLineWidth: 2.2,
          lineWidthUnits: 'pixels',
          onHover: updateTooltip,
          onClick: handleDeckClick
        }));
        layers.push(new deck.TextLayer({
          id: 'traffic-cluster-labels',
          data: feats.filter(d => d.properties.cluster),
          billboard: true,
          getPosition: d => d.geometry.coordinates,
          getText: d => String(d.properties.point_count_abbreviated),
          getSize: 12,
          getColor: [236, 252, 255, 255],
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          fontWeight: 700,
          pickable: false
        }));
      } else {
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
            updateTriggers: {
              getFillColor: [state.selectedTrafficId]
            }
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
          getFillColor: d => d.id === state.selectedTrafficId ? [0, 230, 118, 220] : [0, 229, 255, 110],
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
    }

    // 4. Speed Cameras / Peltipoliisit
    if (state.showSpeed && state.filteredSpeed.length) {
      if (state.cluster) {
        const feats = queryClusterFeatures(scSpeed);
        layers.push(new deck.ScatterplotLayer({
          id: 'speed-clusters',
          data: feats,
          pickable: true,
          billboard: true,
          stroked: true,
          filled: true,
          radiusUnits: 'pixels',
          getPosition: d => d.geometry.coordinates,
          getRadius: d => d.properties.cluster ? Math.min(25, 13 + Math.log2(d.properties.point_count) * 2.2) : (d.properties.item.ms ? 10.5 : 6.5),
          getFillColor: d => {
            if (d.properties.cluster) return [52, 10, 26, 225];
            const c = d.properties.item;
            if (c.ms) return [255, 213, 0, 250];
            return (c.t === 'speed_redlight' || c.t === 'redlight') ? [255, 179, 0, 210] : [26, 9, 16, 225];
          },
          getLineColor: d => {
            if (d.properties.cluster) return [255, 46, 99, 255];
            const c = d.properties.item;
            return (c.t === 'speed_redlight' || c.t === 'redlight') ? [255, 179, 0, 255] : [225, 29, 72, 255];
          },
          getLineWidth: 2.3,
          lineWidthUnits: 'pixels',
          onHover: updateTooltip,
          onClick: handleDeckClick
        }));
        layers.push(new deck.TextLayer({
          id: 'speed-cluster-labels',
          data: feats.filter(d => d.properties.cluster || (zoom >= 9 && d.properties.item?.ms)),
          billboard: true,
          getPosition: d => d.geometry.coordinates,
          getText: d => d.properties.cluster ? String(d.properties.point_count_abbreviated) : String(d.properties.item.ms),
          getSize: d => d.properties.cluster ? 12 : 9.5,
          getColor: d => d.properties.cluster ? [255, 234, 240, 255] : [17, 17, 17, 255],
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          fontWeight: 800,
          pickable: false
        }));
      } else {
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
          updateTriggers: {
            getRadius: [zoom >= 9.5]
          }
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
    }

    // 5. Traffic Surveillance Cameras
    if (state.showSurv && state.filteredSurv.length) {
      const data = state.cluster ? queryClusterFeatures(scSurv) : state.filteredSurv;
      layers.push(new deck.ScatterplotLayer({
        id: 'surv-pins',
        data,
        pickable: true,
        billboard: true,
        stroked: true,
        filled: true,
        radiusUnits: 'pixels',
        getPosition: d => d.geometry ? d.geometry.coordinates : [d.lon, d.lat],
        getRadius: d => d.properties?.cluster ? 14 : 6,
        getFillColor: [64, 34, 118, 210],
        getLineColor: [179, 136, 255, 255],
        getLineWidth: 2,
        lineWidthUnits: 'pixels',
        onHover: updateTooltip,
        onClick: handleDeckClick
      }));
    }

    deckOverlay.setProps({ layers });
  }

  // ==========================================================================
  // 6. Live Traffic / Weather Camera Picture Overlay Engine
  //    Projects live Digitraffic JPEGs directly onto the 3D map with stable
  //    screen-space decluttering & zero-flicker DOM pooling.
  // ==========================================================================
  const overlayLayerEl = document.getElementById('cam-overlay-layer');
  const overlayCountEl = document.getElementById('overlay-count');
  const activeCardNodes = new Map(); // cam.id -> { el, img, cam, presetIdx, ts }
  let overlayRaf = null;

  function scheduleOverlaySync() {
    if (overlayRaf) return;
    overlayRaf = requestAnimationFrame(() => {
      overlayRaf = null;
      syncLiveCamOverlays();
    });
  }

  function clearAllOverlayCards() {
    for (const entry of activeCardNodes.values()) {
      entry.el.remove();
    }
    activeCardNodes.clear();
    overlayCountEl.textContent = '0 shown';
  }

  function createLiveCamCard(cam, cfg) {
    const el = document.createElement('div');
    el.className = `live-cam-card size-${state.overlaySize}`;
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
            ${presets.length > 1 ? `
              <span class="preset-nav" title="Switch camera view">
                <button class="preset-nav-btn" data-dir="-1" type="button">‹</button>
                <span class="preset-counter">${idx + 1}/${presets.length}</span>
                <button class="preset-nav-btn" data-dir="1" type="button">›</button>
              </span>` : ''}
          </div>
          <div class="live-cam-cap" title="${esc(cam.n)}">${esc(shortName)}</div>
        </div>
      </div>
      <div class="live-cam-stem"></div>
    `;

    const img = el.querySelector('img');
    img.addEventListener('load', () => img.classList.add('loaded'));
    img.addEventListener('error', () => { img.style.opacity = '0.25'; });
    img.src = `https://weathercam.digitraffic.fi/${pid}.jpg?t=${state.picCacheTs}`;

    // Preset angle switcher right on the map card
    el.querySelectorAll('.preset-nav-btn').forEach(btn => {
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const dir = parseInt(btn.dataset.dir, 10);
        const cur = state.presetIndexById[cam.id] || 0;
        const next = (cur + dir + presets.length) % presets.length;
        state.presetIndexById[cam.id] = next;
        const nextPid = presets[next];
        const counter = el.querySelector('.preset-counter');
        if (counter) counter.textContent = `${next + 1}/${presets.length}`;
        img.classList.remove('loaded');
        img.src = `https://weathercam.digitraffic.fi/${nextPid}.jpg?t=${state.picCacheTs}`;
      });
    });

    // Click card -> open full Inspector drawer
    el.addEventListener('click', (ev) => {
      ev.stopPropagation();
      openTrafficInspector(cam);
    });

    overlayLayerEl.appendChild(el);
    return { el, img, cam, presetIdx: idx, ts: state.picCacheTs, size: state.overlaySize };
  }

  function syncLiveCamOverlays() {
    if (!state.showLiveOverlay || !state.showTraffic || !state.filteredTraffic.length) {
      if (activeCardNodes.size) clearAllOverlayCards();
      return;
    }

    const cfg = OVERLAY_PRESETS[state.overlaySize] || OVERLAY_PRESETS.md;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // Respect open sidebars so floating cam cards never hide awkwardly behind panels
    const sbCollapsed = document.getElementById('sidebar').classList.contains('collapsed');
    const inspOpen = document.getElementById('inspector').classList.contains('open');
    const safeLeft = (!sbCollapsed && vw > 760) ? 386 : 16;
    const safeRight = (inspOpen && vw > 760) ? vw - 426 : vw - 16;
    const safeTop = 16;
    const safeBottom = vh - 26;

    const bounds = map.getBounds();
    const minLon = bounds.getWest() - 0.15;
    const maxLon = bounds.getEast() + 0.15;
    const minLat = bounds.getSouth() - 0.10;
    const maxLat = bounds.getNorth() + 0.10;

    // Collect candidates inside viewport
    const candidates = [];
    for (const c of state.filteredTraffic) {
      if (!c.p || !c.p.length) continue;
      if (c.lon < minLon || c.lon > maxLon || c.lat < minLat || c.lat > maxLat) continue;
      const pt = map.project([c.lon, c.lat]);
      if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
      // Check visible card anchor bounds
      const cardLeft = pt.x - cfg.w / 2;
      const cardRight = pt.x + cfg.w / 2;
      const cardTop = pt.y - cfg.h - cfg.stem;
      const cardBottom = pt.y;
      if (cardRight < safeLeft || cardLeft > safeRight || cardBottom < safeTop || cardTop > safeBottom) continue;
      // Ensure card stays mostly inside clear map area
      if (pt.x < safeLeft + cfg.w * 0.35 || pt.x > safeRight - cfg.w * 0.35) continue;
      if (cardTop < safeTop) continue;

      const prio = (c.id === state.selectedTrafficId) ? 1e7 : (c._prio || 0);
      candidates.push({ c, x: pt.x, y: pt.y, prio });
    }

    // Deterministic priority sort (selected first, then major roads & multi-preset cams)
    candidates.sort((a, b) => b.prio - a.prio);

    // Greedy screen-space collision avoidance
    const placedRects = [];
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

    // Reconcile DOM nodes without flickering
    const chosenIds = new Set(chosen.map(item => item.c.id));

    for (const [id, entry] of activeCardNodes.entries()) {
      if (!chosenIds.has(id)) {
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
        if (entry.size !== state.overlaySize) {
          entry.el.className = `live-cam-card size-${state.overlaySize}`;
          entry.size = state.overlaySize;
        }
        if (entry.ts !== state.picCacheTs) {
          const idx = state.presetIndexById[c.id] || 0;
          const pid = c.p[idx] || c.p[0];
          entry.img.src = `https://weathercam.digitraffic.fi/${pid}.jpg?t=${state.picCacheTs}`;
          entry.ts = state.picCacheTs;
        }
      }
      entry.el.classList.toggle('selected', c.id === state.selectedTrafficId);
      // Depth-sort by screen Y so lower (closer in 3D perspective) cards layer cleanly in front
      entry.el.style.zIndex = c.id === state.selectedTrafficId ? '750' : String(Math.round(50 + y * 0.25));
      entry.el.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) translate(-50%, -100%)`;
    }

    overlayCountEl.textContent = `${chosen.length} shown`;
  }

  // ==========================================================================
  // 7. Filtering & Layer Rebuild
  // ==========================================================================
  function matchesSpeedLimit(cam) {
    const f = state.speedFilter;
    if (f === 'all') return true;
    const v = parseInt(cam.ms || '', 10);
    if (f === 'unknown') return isNaN(v);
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
      ? state.data.speed.filter(c => matchesSpeedLimit(c) && matchesSearch(`${c.id} ${c.n || ''} ${c.ms || ''} ${c.r || ''} ${c.city || ''} ${c.near || ''} ${c.note || ''} peltipoliisi speed`))
      : [];

    state.filteredSurv = state.showSurv
      ? state.data.surveillance.filter(c => matchesSearch(`${c.id} ${c.n || ''} ${c.op || ''} ${c.city || ''} ${c.near || ''} surveillance`))
      : [];

    // Rebuild Supercluster indices
    scTraffic = buildSupercluster(state.filteredTraffic, 'traffic');
    scSpeed = buildSupercluster(state.filteredSpeed, 'speed');
    scSurv = buildSupercluster(state.filteredSurv, 'surv');

    updateDeckLayers();
    scheduleOverlaySync();

    // Update stats
    const totalFeeds = state.filteredTraffic.reduce((acc, c) => acc + (c.p ? c.p.length : 0), 0);
    document.getElementById('stat-traffic').textContent = state.filteredTraffic.length.toLocaleString();
    document.getElementById('stat-speed').textContent = state.filteredSpeed.length.toLocaleString();
    document.getElementById('stat-feeds').textContent = totalFeeds.toLocaleString();
    document.getElementById('meta-traffic').textContent = `${state.data.traffic.length} stations · ${state.data.traffic.reduce((a, c) => a + (c.p?.length || 0), 0)} feeds`;
    document.getElementById('meta-speed').textContent = `${state.data.speed.length} fixed cameras`;
    document.getElementById('meta-surv').textContent = `${state.data.surveillance.length} surveillance cams`;

    renderSearchResults();
  }

  function renderSearchResults() {
    const listEl = document.getElementById('results-list');
    const cntEl = document.getElementById('match-count');
    const q = state.search.trim();
    if (!q) {
      listEl.style.display = 'none';
      cntEl.textContent = '';
      return;
    }
    const combined = [
      ...state.filteredTraffic.map(c => ({ kind: 'traffic', cam: c, label: c.n, sub: `${c.r || c.id} · ${c.city}` })),
      ...state.filteredSpeed.map(c => ({ kind: 'speed', cam: c, label: c.n || (c.near ? `Near ${c.near}` : `Speed Cam ${c.city}`), sub: `${c.ms ? c.ms + ' km/h' : 'Speed'} · ${c.city}` })),
      ...state.filteredSurv.map(c => ({ kind: 'surv', cam: c, label: c.n, sub: c.city || 'Surveillance' }))
    ];
    cntEl.textContent = `${combined.length} matches`;
    listEl.style.display = 'flex';
    if (!combined.length) {
      listEl.innerHTML = `<div style="padding:10px;color:var(--muted);font-size:12px;text-align:center;">No cameras match "${esc(q)}"</div>`;
      return;
    }
    const shown = combined.slice(0, 60);
    listEl.innerHTML = shown.map((item, idx) => {
      const dotCls = item.kind === 'traffic' ? 'cyan' : item.kind === 'speed' ? 'rose' : 'violet';
      return `<div class="res-item" data-idx="${idx}">
        <div class="res-left"><span class="dot ${dotCls}" style="width:8px;height:8px;"></span><span class="res-name">${esc(item.label)}</span></div>
        <span class="res-sub">${esc(item.sub)}</span>
      </div>`;
    }).join('') + (combined.length > 60 ? `<div style="padding:6px;text-align:center;color:var(--muted);font-size:11px;">+ ${combined.length - 60} more on map</div>` : '');

    listEl.querySelectorAll('.res-item').forEach(el => {
      el.addEventListener('click', () => {
        const it = shown[parseInt(el.dataset.idx, 10)];
        map.flyTo({ center: [it.cam.lon, it.cam.lat], zoom: 13, pitch: state.enable3D ? 48 : 0, duration: 750 });
        if (it.kind === 'traffic') openTrafficInspector(it.cam);
        else if (it.kind === 'speed') openSpeedInspector(it.cam);
        else openSurvInspector(it.cam);
      });
    });
  }

  // ==========================================================================
  // 8. Inspector Drawer, Lightbox & Radar Scanner
  // ==========================================================================
  function openInspector(badge, badgeColor, title, sub, bodyHtml) {
    const b = document.getElementById('insp-badge');
    b.textContent = badge;
    b.style.color = badgeColor;
    b.style.borderColor = badgeColor;
    b.style.background = 'rgba(255,255,255,0.06)';
    document.getElementById('insp-title').textContent = title;
    document.getElementById('insp-sub').textContent = sub;
    document.getElementById('insp-body').innerHTML = bodyHtml;
    document.getElementById('inspector').classList.add('open');
    scheduleOverlaySync();
  }

  window.copyCoords = function (lat, lon) {
    const txt = `${lat}, ${lon}`;
    navigator.clipboard?.writeText(txt).then(() => toast(`Copied ${txt}`)).catch(() => toast(txt));
  };

  window.openLightbox = function (src, caption) {
    document.getElementById('lightbox-img').src = src;
    document.getElementById('lightbox-cap').textContent = caption;
    document.getElementById('lightbox').classList.add('open');
  };

  async function openTrafficInspector(cam) {
    state.selectedTrafficId = cam.id;
    updateDeckLayers();
    scheduleOverlaySync();

    const ts = Date.now();
    const presets = cam.p || [];
    const nearSpeed = state.data.speed
      .map(s => ({ s, d: haversineKm(cam.lat, cam.lon, s.lat, s.lon) }))
      .filter(x => x.d <= 15)
      .sort((a, b) => a.d - b.d)
      .slice(0, 5);

    const cardsHtml = presets.map((pid, idx) => `
      <div class="cam-card" id="preset-card-${esc(pid)}">
        <div class="cam-card-head">
          <span class="preset-label" style="font-weight:600;">View #${idx + 1} · <span style="font-family:var(--mono);color:var(--cyan);">${esc(pid)}</span></span>
          <span class="preset-res" style="color:var(--muted);font-family:var(--mono);font-size:10.5px;">LIVE</span>
        </div>
        <div class="cam-img-wrap" onclick="openLightbox('https://weathercam.digitraffic.fi/${esc(pid)}.jpg?t=${ts}', '${esc(cam.n)} — ${esc(pid)}')">
          <img src="https://weathercam.digitraffic.fi/${esc(pid)}.jpg?t=${ts}" loading="lazy" alt="${esc(pid)}"
               onerror="this.parentElement.innerHTML='<div class=cam-img-err>Image temporarily unavailable from Digitraffic</div>'" />
        </div>
      </div>
    `).join('');

    const nearHtml = nearSpeed.length ? `
      <div>
        <div class="section-label"><span>Nearest Speed Cameras (&le;15 km)</span></div>
        <div class="results-list" style="max-height:150px;">
          ${nearSpeed.map(x => `
            <div class="res-item" onclick="jumpToSpeed(${x.s.id})">
              <div class="res-left"><span class="dot rose" style="width:8px;height:8px;"></span><span class="res-name">${esc(x.s.ms ? x.s.ms + ' km/h Speed Cam' : 'Speed Camera')} ${x.s.dir ? '(' + esc(x.s.dir) + ')' : ''}</span></div>
              <span class="res-sub">${x.d.toFixed(1)} km</span>
            </div>
          `).join('')}
        </div>
      </div>` : '';

    const html = `
      <div class="kv-grid">
        <div class="kv"><div class="kv-k">Station ID</div><div class="kv-v" style="color:var(--cyan);">${esc(cam.id)}</div></div>
        <div class="kv"><div class="kv-k">Road / Region</div><div class="kv-v" id="meta-road">${esc(cam.r || '—')} · ${esc(cam.city || '')}</div></div>
        <div class="kv"><div class="kv-k">Coordinates</div><div class="kv-v">${cam.lat}, ${cam.lon}</div></div>
        <div class="kv"><div class="kv-k">Camera Feeds</div><div class="kv-v">${presets.length} active views</div></div>
      </div>
      <div class="btn-row">
        <button class="btn primary" onclick="refreshTrafficImages('${esc(cam.id)}')">↻ Reload Live Pics</button>
        <button class="btn" onclick="copyCoords(${cam.lat}, ${cam.lon})">⎘ Copy GPS</button>
      </div>
      <div class="btn-row">
        <a class="btn" style="text-decoration:none;" target="_blank" href="https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${cam.lat},${cam.lon}">Street View ↗</a>
        <a class="btn" style="text-decoration:none;" target="_blank" href="https://liikennetilanne.fintraffic.fi/map/?x=${cam.lon}&y=${cam.lat}&z=13">Fintraffic Map ↗</a>
      </div>
      <div class="section-label"><span>Live Camera Views (Click to Zoom)</span></div>
      <div class="cam-grid">${cardsHtml}</div>
      ${nearHtml}
    `;

    openInspector(
      'FINTRAFFIC TRAFFIC CAM',
      'var(--cyan)',
      cam.n,
      `${cam.city || 'Finland'} · Updated ${cam.u ? cam.u.slice(0, 16).replace('T', ' ') + ' UTC' : 'Live'}`,
      html
    );

    // Lazy-fetch detailed station metadata from Digitraffic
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
      if (detail && detail.properties) {
        const p = detail.properties;
        const fiName = p.names?.fi || p.names?.en || cam.n;
        const muni = p.municipality || cam.city || '';
        if (document.getElementById('insp-title').textContent === cam.n) {
          document.getElementById('insp-title').textContent = fiName;
          const subEl = document.getElementById('insp-sub');
          subEl.textContent = `${muni}${p.cameraType ? ' · ' + p.cameraType : ''} · Live every ${Math.round((p.collectionInterval || 600) / 60)}m`;
          const roadEl = document.getElementById('meta-road');
          if (roadEl && muni) roadEl.textContent = `${cam.r || 'Road'} · ${muni}`;
          (p.presets || []).forEach(pr => {
            const card = document.getElementById(`preset-card-${pr.id}`);
            if (card) {
              const lbl = card.querySelector('.preset-label');
              const res = card.querySelector('.preset-res');
              if (lbl && pr.presentationName) lbl.innerHTML = `${esc(pr.presentationName)} · <span style="font-family:var(--mono);color:var(--cyan);">${esc(pr.id)}</span>`;
              if (res && pr.resolution) res.textContent = pr.resolution;
            }
          });
        }
      }
    } catch (_) { /* silent fallback */ }
  }

  window.refreshTrafficImages = function () {
    const ts = Date.now();
    state.picCacheTs = ts;
    document.querySelectorAll('#insp-body .cam-card img').forEach(img => {
      const base = img.src.split('?')[0];
      img.src = `${base}?t=${ts}`;
    });
    scheduleOverlaySync();
    toast('Refreshed live camera feeds');
  };

  window.jumpToSpeed = function (id) {
    const c = state.data.speed.find(x => x.id === id);
    if (c) {
      map.flyTo({ center: [c.lon, c.lat], zoom: 14, pitch: state.enable3D ? 48 : 0, duration: 700 });
      openSpeedInspector(c);
    }
  };

  window.jumpToTraffic = function (id) {
    const c = state.data.traffic.find(x => x.id === id);
    if (c) {
      map.flyTo({ center: [c.lon, c.lat], zoom: 13, pitch: state.enable3D ? 48 : 0, duration: 700 });
      openTrafficInspector(c);
    }
  };

  function openSpeedInspector(cam) {
    state.selectedTrafficId = null;
    updateDeckLayers();
    const isRed = cam.t === 'speed_redlight' || cam.t === 'redlight';
    const typeLabel = cam.t === 'speed_redlight' ? 'Speed + Red-Light Camera' : (cam.t === 'redlight' ? 'Red-Light Camera' : 'Fixed Speed Camera (Peltipoliisi)');
    const nearTraffic = state.data.traffic
      .map(t => ({ t, d: haversineKm(cam.lat, cam.lon, t.lat, t.lon) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, 3);

    const ts = Date.now();
    const nearCamPreview = nearTraffic[0] && nearTraffic[0].d <= 20 && nearTraffic[0].t.p?.[0] ? `
      <div>
        <div class="section-label"><span>Nearest Live Road Cam (${nearTraffic[0].d.toFixed(1)} km away)</span></div>
        <div class="cam-card">
          <div class="cam-card-head">
            <span style="font-weight:600;cursor:pointer;color:var(--cyan);" onclick="jumpToTraffic('${esc(nearTraffic[0].t.id)}')">${esc(nearTraffic[0].t.n)} →</span>
            <span style="font-family:var(--mono);font-size:10.5px;color:var(--muted);">${esc(nearTraffic[0].t.id)}</span>
          </div>
          <div class="cam-img-wrap" onclick="openLightbox('https://weathercam.digitraffic.fi/${esc(nearTraffic[0].t.p[0])}.jpg?t=${ts}', '${esc(nearTraffic[0].t.n)}')">
            <img src="https://weathercam.digitraffic.fi/${esc(nearTraffic[0].t.p[0])}.jpg?t=${ts}" loading="lazy" alt="Nearest road cam" />
          </div>
        </div>
      </div>` : '';

    const html = `
      <div class="speed-sign-hero">
        <div class="fi-sign ${cam.ms ? '' : 'unknown'}">${cam.ms ? esc(cam.ms) : '?!'}</div>
        <div>
          <div style="font-size:14px;font-weight:700;">${esc(typeLabel)}</div>
          <div style="font-size:12px;color:var(--muted);margin-top:3px;">
            ${cam.ms ? `Enforced limit: <strong style="color:#fff;">${esc(cam.ms)} km/h</strong>` : 'Limit not tagged in OSM (verify road signage)'}
          </div>
          ${cam.dir ? `<div style="font-size:11.5px;color:var(--amber);margin-top:3px;font-family:var(--mono);">Direction: ${esc(cam.dir)}</div>` : ''}
        </div>
      </div>

      <div class="kv-grid">
        <div class="kv"><div class="kv-k">Nearest City</div><div class="kv-v">${esc(cam.city || 'Finland')} (${cam.cd ?? '?'} km)</div></div>
        <div class="kv"><div class="kv-k">Road Context</div><div class="kv-v">${esc(cam.r || cam.near || '—')}</div></div>
        <div class="kv"><div class="kv-k">Coordinates</div><div class="kv-v">${cam.lat}, ${cam.lon}</div></div>
        <div class="kv"><div class="kv-k">OSM Node ID</div><div class="kv-v">#${esc(cam.id)}</div></div>
      </div>

      ${cam.note ? `<div class="kv"><div class="kv-k">Mapper Note</div><div class="kv-v" style="font-family:var(--font);font-weight:400;">${esc(cam.note)}</div></div>` : ''}

      <div class="btn-row">
        <a class="btn primary" style="text-decoration:none;" target="_blank" href="https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${cam.lat},${cam.lon}">Google Street View ↗</a>
        <button class="btn" onclick="copyCoords(${cam.lat}, ${cam.lon})">⎘ Copy GPS</button>
      </div>
      <div class="btn-row">
        <a class="btn" style="text-decoration:none;" target="_blank" href="https://www.openstreetmap.org/node/${cam.id}">View on OSM ↗</a>
        <a class="btn" style="text-decoration:none;" target="_blank" href="https://www.google.com/maps/search/?api=1&query=${cam.lat},${cam.lon}">Google Maps ↗</a>
      </div>
      ${nearCamPreview}
    `;

    openInspector(
      isRed ? 'SPEED + RED-LIGHT CAM' : 'SPEED CAMERA · PELTIPOLIISI',
      isRed ? 'var(--amber)' : 'var(--rose)',
      cam.n || (cam.near ? `Speed Camera near ${cam.near}` : `Speed Camera (${cam.city || 'Finland'})`),
      `${cam.city || 'Finland'} · OpenStreetMap Enforcement Data`,
      html
    );
  }

  function openSurvInspector(cam) {
    state.selectedTrafficId = null;
    updateDeckLayers();
    const html = `
      <div class="kv-grid">
        <div class="kv"><div class="kv-k">Operator / Name</div><div class="kv-v">${esc(cam.op || cam.n)}</div></div>
        <div class="kv"><div class="kv-k">Nearest City</div><div class="kv-v">${esc(cam.city || 'Finland')} (${cam.cd ?? '?'} km)</div></div>
        <div class="kv"><div class="kv-k">Coordinates</div><div class="kv-v">${cam.lat}, ${cam.lon}</div></div>
        <div class="kv"><div class="kv-k">OSM Node ID</div><div class="kv-v">#${esc(cam.id)}</div></div>
      </div>
      ${cam.note ? `<div class="kv"><div class="kv-k">Note</div><div class="kv-v" style="font-family:var(--font);font-weight:400;">${esc(cam.note)}</div></div>` : ''}
      <div class="btn-row">
        <a class="btn primary" style="text-decoration:none;" target="_blank" href="https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${cam.lat},${cam.lon}">Street View ↗</a>
        <a class="btn" style="text-decoration:none;" target="_blank" href="https://www.openstreetmap.org/node/${cam.id}">View on OSM ↗</a>
      </div>
    `;
    openInspector('TRAFFIC SURVEILLANCE', 'var(--violet)', cam.n || 'Traffic Surveillance Camera', `${cam.city || 'Finland'} · OSM Surveillance`, html);
  }

  function scanRadius(lat, lon, radiusKm = 15) {
    state.scanCenter = { lat, lon, radiusKm };
    updateDeckLayers();

    const nearT = state.data.traffic.map(c => ({ c, d: haversineKm(lat, lon, c.lat, c.lon) })).filter(x => x.d <= radiusKm).sort((a, b) => a.d - b.d);
    const nearS = state.data.speed.map(c => ({ c, d: haversineKm(lat, lon, c.lat, c.lon) })).filter(x => x.d <= radiusKm).sort((a, b) => a.d - b.d);

    const html = `
      <div class="kv-grid">
        <div class="kv"><div class="kv-k">Traffic Cams</div><div class="kv-v" style="color:var(--cyan);">${nearT.length} in ${radiusKm} km</div></div>
        <div class="kv"><div class="kv-k">Speed Cams</div><div class="kv-v" style="color:var(--rose);">${nearS.length} in ${radiusKm} km</div></div>
      </div>
      <button class="btn danger" onclick="clearScanCircle()">× Clear Radar Circle</button>
      <div class="section-label"><span>Speed Cameras in Range (${nearS.length})</span></div>
      <div class="results-list" style="max-height:190px;">
        ${nearS.length ? nearS.slice(0, 40).map(x => `
          <div class="res-item" onclick="jumpToSpeed(${x.c.id})">
            <div class="res-left"><span class="dot rose" style="width:8px;height:8px;"></span><span class="res-name">${esc(x.c.ms ? x.c.ms + ' km/h' : 'Speed Cam')} · ${esc(x.c.near || x.c.city || '')}</span></div>
            <span class="res-sub">${x.d.toFixed(1)} km</span>
          </div>`).join('') : '<div style="padding:8px;color:var(--muted);font-size:12px;">No speed cameras in this radius.</div>'}
      </div>
      <div class="section-label"><span>Traffic Cameras in Range (${nearT.length})</span></div>
      <div class="results-list" style="max-height:190px;">
        ${nearT.length ? nearT.slice(0, 40).map(x => `
          <div class="res-item" onclick="jumpToTraffic('${esc(x.c.id)}')">
            <div class="res-left"><span class="dot cyan" style="width:8px;height:8px;"></span><span class="res-name">${esc(x.c.n)}</span></div>
            <span class="res-sub">${x.d.toFixed(1)} km</span>
          </div>`).join('') : '<div style="padding:8px;color:var(--muted);font-size:12px;">No traffic cameras in this radius.</div>'}
      </div>
    `;
    openInspector('RADIUS RADAR SCAN', 'var(--green)', `${radiusKm} km Scan`, `Center: ${lat.toFixed(4)}, ${lon.toFixed(4)}`, html);
  }

  window.clearScanCircle = function () {
    state.scanCenter = null;
    updateDeckLayers();
    document.getElementById('inspector').classList.remove('open');
    scheduleOverlaySync();
  };

  // ==========================================================================
  // 9. Live API Refresh & Exporters
  // ==========================================================================
  async function liveRefresh() {
    const badge = document.getElementById('sync-badge');
    badge.textContent = 'SYNCING...';
    toast('Fetching live data from Fintraffic Digitraffic & Overpass...');
    let updatedT = false, updatedS = false;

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

    try {
      const q = `[out:json][timeout:35];(area["ISO3166-1"="FI"][admin_level=2];area["ISO3166-1"="AX"][admin_level=2];)->.fi;(node["highway"="speed_camera"](area.fi);relation["type"="enforcement"]["enforcement"~"maxspeed|red_light"](area.fi););out body;>;out skel qt;`;
      const r = await fetch('https://overpass-api.de/api/interpreter', { method: 'POST', body: 'data=' + encodeURIComponent(q) });
      if (r.ok) {
        const osm = await r.json();
        const nodes = new Map();
        const relMap = new Map();
        for (const el of osm.elements || []) {
          if (el.type === 'node') nodes.set(el.id, el);
          else if (el.type === 'relation') {
            for (const m of el.members || []) {
              if (m.type === 'node' && (m.role === 'device' || m.role === 'force')) {
                if (!relMap.has(m.ref)) relMap.set(m.ref, []);
                relMap.get(m.ref).push(el.tags || {});
              }
            }
          }
        }
        const nextSpeed = [];
        for (const [id, n] of nodes.entries()) {
          const tags = n.tags || {};
          const rts = relMap.get(id) || [];
          const isSpeed = tags.highway === 'speed_camera' || rts.some(x => (x.enforcement || '').includes('maxspeed'));
          const isRed = (tags.enforcement || '').includes('red_light') || rts.some(x => (x.enforcement || '').includes('red_light') || (x.enforcement || '').includes('traffic_signals'));
          if (!isSpeed && !isRed) continue;
          const msRaw = tags.maxspeed || (rts.find(x => x.maxspeed)?.maxspeed) || '';
          const ms = String(msRaw).replace(/[^0-9]/g, '');
          const dir = tags.direction || (rts.find(x => x.direction)?.direction) || '';
          nextSpeed.push({ id, lat: +n.lat.toFixed(5), lon: +n.lon.toFixed(5), ms, dir, t: (isSpeed && isRed) ? 'speed_redlight' : (isRed ? 'redlight' : 'speed'), n: tags.name || '' });
        }
        if (nextSpeed.length > 100) { state.data.speed = nextSpeed; updatedS = true; }
      }
    } catch (e) { console.warn('Overpass refresh failed:', e); }

    state.picCacheTs = Date.now();
    rebuildLayers();
    badge.textContent = updatedT || updatedS ? 'SYNCED' : 'DECK.GL LIVE';
    toast(updatedT && updatedS ? 'Live refresh complete (Digitraffic + OSM)!' : updatedT ? 'Refreshed Digitraffic traffic cams & live photos!' : 'Refreshed live camera pictures (using embedded snapshot)');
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
        properties: { category: 'traffic_camera', id: c.id, name: c.n, road: c.r, city: c.city, presets: c.p, imageUrl: c.p?.[0] ? `https://weathercam.digitraffic.fi/${c.p[0]}.jpg` : null }
      })),
      ...state.filteredSpeed.map(c => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [c.lon, c.lat] },
        properties: { category: c.t === 'speed_redlight' ? 'speed_redlight_camera' : 'speed_camera', osm_id: c.id, maxspeed: c.ms || null, direction: c.dir || null, city: c.city, near: c.near || null }
      })),
      ...state.filteredSurv.map(c => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [c.lon, c.lat] },
        properties: { category: 'traffic_surveillance', osm_id: c.id, name: c.n, operator: c.op || null, city: c.city }
      }))
    ];
    downloadBlob(JSON.stringify({ type: 'FeatureCollection', features }, null, 2), 'finland-cameras.geojson', 'application/geo+json');
  }

  function exportCSV() {
    const rows = [['category', 'id', 'name', 'road', 'city', 'lat', 'lon', 'maxspeed_kmh', 'direction', 'live_image_url']];
    const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    state.filteredTraffic.forEach(c => rows.push(['traffic_camera', c.id, c.n, c.r || '', c.city || '', c.lat, c.lon, '', '', c.p?.[0] ? `https://weathercam.digitraffic.fi/${c.p[0]}.jpg` : '']));
    state.filteredSpeed.forEach(c => rows.push([c.t, c.id, c.n || c.near || 'Speed Camera', c.r || '', c.city || '', c.lat, c.lon, c.ms || '', c.dir || '', '']));
    state.filteredSurv.forEach(c => rows.push(['surveillance', c.id, c.n, '', c.city || '', c.lat, c.lon, '', c.dir || '', '']));
    downloadBlob(rows.map(r => r.map(q).join(',')).join('\n'), 'finland-cameras.csv', 'text/csv;charset=utf-8');
  }

  function exportGPX() {
    const wpts = [
      ...state.filteredSpeed.map(c => `  <wpt lat="${c.lat}" lon="${c.lon}"><name>${esc((c.ms ? c.ms + ' km/h ' : '') + 'SpeedCam')}</name><desc>${esc(c.near || c.city || 'Finland')}</desc><type>speed_camera</type></wpt>`),
      ...state.filteredTraffic.map(c => `  <wpt lat="${c.lat}" lon="${c.lon}"><name>${esc(c.n)}</name><desc>${esc(c.id)}</desc><type>traffic_camera</type></wpt>`)
    ].join('\n');
    const gpx = `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="FinlandCameras3D">\n${wpts}\n</gpx>`;
    downloadBlob(gpx, 'finland-cameras.gpx', 'application/gpx+xml');
  }

  // ==========================================================================
  // 10. Map Events & UI Wiring
  // ==========================================================================
  const compassArrow = document.getElementById('compass-arrow');

  function syncHudFromCamera() {
    const bearing = map.getBearing();
    const pitch = map.getPitch();
    compassArrow.style.transform = `rotate(${-bearing}deg)`;
    document.getElementById('ctrl-3d').classList.toggle('active', pitch > 8);
  }

  let lastDeckZoomBucket = Math.floor(INITIAL_VIEW.zoom);
  map.on('move', () => {
    syncHudFromCamera();
    scheduleOverlaySync();
    const zb = Math.floor(map.getZoom());
    if (state.cluster || zb !== lastDeckZoomBucket) {
      lastDeckZoomBucket = zb;
      updateDeckLayers();
    }
  });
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

  // Distinguish right-click (radar scan) from right-drag (3D rotate/pitch)
  let rightDownPos = null;
  map.getContainer().addEventListener('mousedown', (e) => {
    if (e.button === 2) rightDownPos = { x: e.clientX, y: e.clientY };
  });
  map.on('contextmenu', (e) => {
    if (rightDownPos) {
      const dx = e.originalEvent.clientX - rightDownPos.x;
      const dy = e.originalEvent.clientY - rightDownPos.y;
      rightDownPos = null;
      if (Math.hypot(dx, dy) > 6) return; // user right-dragged to rotate 3D
    }
    scanRadius(e.lngLat.lat, e.lngLat.lng, 15);
  });

  // Toggle helpers
  function syncLiveOverlayUI() {
    document.getElementById('tog-live-overlay').classList.toggle('active', state.showLiveOverlay);
    document.getElementById('ctrl-live').classList.toggle('active', state.showLiveOverlay);
    document.getElementById('overlay-subcontrols').classList.toggle('disabled', !state.showLiveOverlay);
    scheduleOverlaySync();
  }

  document.getElementById('tog-live-overlay').addEventListener('click', () => {
    state.showLiveOverlay = !state.showLiveOverlay;
    syncLiveOverlayUI();
  });
  document.getElementById('ctrl-live').addEventListener('click', () => {
    state.showLiveOverlay = !state.showLiveOverlay;
    syncLiveOverlayUI();
    toast(state.showLiveOverlay ? 'Live camera photo overlays enabled' : 'Live camera photo overlays hidden');
  });

  document.querySelectorAll('#overlay-size-chips .chip').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#overlay-size-chips .chip').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.overlaySize = btn.dataset.size;
      scheduleOverlaySync();
    });
  });

  document.getElementById('btn-refresh-pics').addEventListener('click', () => {
    state.picCacheTs = Date.now();
    scheduleOverlaySync();
    toast('Reloaded all live camera pictures on map');
  });

  function wireToggle(id, prop, extra) {
    const el = document.getElementById(id);
    el.addEventListener('click', () => {
      state[prop] = !state[prop];
      el.classList.toggle('active', state[prop]);
      if (extra) extra();
      rebuildLayers();
    });
  }
  wireToggle('tog-traffic', 'showTraffic');
  wireToggle('tog-speed', 'showSpeed');
  wireToggle('tog-surv', 'showSurv');
  wireToggle('tog-cluster', 'cluster');
  wireToggle('tog-heat', 'heatmap');
  wireToggle('tog-3d', 'enable3D', () => {
    sync3DBuildings();
    map.easeTo({ pitch: state.enable3D ? 46 : 0, bearing: state.enable3D ? 10 : 0, duration: 550 });
  });

  // Floating 3D HUD controls
  document.getElementById('ctrl-3d').addEventListener('click', () => {
    const nextPitch = map.getPitch() > 8 ? 0 : 48;
    map.easeTo({ pitch: nextPitch, duration: 500 });
  });
  document.getElementById('ctrl-compass').addEventListener('click', () => {
    map.easeTo({ bearing: 0, duration: 450 });
  });
  document.getElementById('ctrl-zoom-in').addEventListener('click', () => map.zoomIn({ duration: 300 }));
  document.getElementById('ctrl-zoom-out').addEventListener('click', () => map.zoomOut({ duration: 300 }));

  // Speed chips
  document.querySelectorAll('#speed-chips .chip').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#speed-chips .chip').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.speedFilter = btn.dataset.ms;
      rebuildLayers();
    });
  });

  // Region Quick Jump chips
  document.querySelectorAll('#region-chips .chip').forEach(btn => {
    btn.addEventListener('click', () => {
      map.flyTo({
        center: [parseFloat(btn.dataset.lon), parseFloat(btn.dataset.lat)],
        zoom: parseFloat(btn.dataset.z),
        pitch: state.enable3D ? parseFloat(btn.dataset.pitch || '45') : 0,
        bearing: state.enable3D ? parseFloat(btn.dataset.bearing || '0') : 0,
        duration: 950
      });
    });
  });

  // Basemap chips
  document.querySelectorAll('#basemap-chips .chip').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#basemap-chips .chip').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.basemap = btn.dataset.bm;
      map.setStyle(MAP_STYLES[state.basemap]);
    });
  });

  // Search
  const searchInput = document.getElementById('search-input');
  const searchClear = document.getElementById('search-clear');
  let searchDebounce = null;
  searchInput.addEventListener('input', () => {
    searchClear.classList.toggle('show', !!searchInput.value);
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => {
      state.search = searchInput.value;
      rebuildLayers();
    }, 160);
  });
  searchClear.addEventListener('click', () => {
    searchInput.value = '';
    searchClear.classList.remove('show');
    state.search = '';
    rebuildLayers();
  });

  // Sidebar / Inspector / Lightbox toggles
  document.getElementById('toggle-sidebar').addEventListener('click', () => {
    document.getElementById('sidebar').classList.toggle('collapsed');
    setTimeout(scheduleOverlaySync, 260);
  });
  document.getElementById('insp-close').addEventListener('click', () => {
    document.getElementById('inspector').classList.remove('open');
    state.selectedTrafficId = null;
    updateDeckLayers();
    setTimeout(scheduleOverlaySync, 260);
  });
  document.getElementById('lightbox').addEventListener('click', () => {
    document.getElementById('lightbox').classList.remove('open');
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      document.getElementById('lightbox').classList.remove('open');
      document.getElementById('inspector').classList.remove('open');
      state.selectedTrafficId = null;
      updateDeckLayers();
      scheduleOverlaySync();
    }
  });

  document.getElementById('btn-sync').addEventListener('click', liveRefresh);
  document.getElementById('btn-scan').addEventListener('click', () => {
    const c = map.getCenter();
    scanRadius(c.lat, c.lng, 15);
  });
  document.getElementById('exp-geojson').addEventListener('click', exportGeoJSON);
  document.getElementById('exp-csv').addEventListener('click', exportCSV);
  document.getElementById('exp-gpx').addEventListener('click', exportGPX);

  // Auto-refresh overlaid live camera JPEGs every 5 minutes
  setInterval(() => {
    if (state.showLiveOverlay && document.visibilityState === 'visible') {
      state.picCacheTs = Date.now();
      scheduleOverlaySync();
    }
  }, 5 * 60 * 1000);
})();
