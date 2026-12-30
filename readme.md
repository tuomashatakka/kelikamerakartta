# liikennekamerat

Suomen liikennekamerat (Fintraffic Kelikamerat) ja peltipoliisit 3D-kartalla (**deck.gl** + **MapLibre GL**).

**Live demo:** https://tuomashatakka.github.io/kelikamerakartta/

## Features

- **deck.gl WebGL 3D Engine** (inspired by [`kartta-pysakointi`](https://github.com/tuomashatakka/kartta-pysakointi)):
  - Tilted 3D perspective (`pitch: 46°`, `bearing: 10°`) with 3D extruded buildings (`fill-extrusion` on OpenFreeMap vector tiles — no API key required).
  - `LightingEffect` (`AmbientLight` + dual `PointLight`s + PBR material) lighting 3D `ColumnLayer` traffic camera beacons.
  - WebGL `ScatterplotLayer`, `TextLayer` (Finnish speed limit signs), `HeatmapLayer` (enforcement corridors), `GeoJsonLayer` (15 km radar scan ring), and optional `Supercluster` grouping.
- **Live Traffic / Weather Camera Picture Overlays**:
  - Live `weathercam.digitraffic.fi` JPEGs overlaid directly on the 3D map, anchored to each station's WebGL beacon.
  - Smart deterministic screen-space decluttering (zero flickering while panning/tilting, respects open sidebars).
  - Compact / Medium / Large overlay sizes, inline preset angle cycling (`‹ 1/4 ›`), hover zoom preview, click-to-inspect all angles & Lightbox, and automatic 5-minute refresh.
- **Search, Filters & Export**:
  - Search by road (`VT4`, `KT50`, `ST101`), city, or station ID; filter speed cameras by speed limit; quick-jump across Finnish cities; right-click 15 km radar scan; GeoJSON / CSV / GPX export.

## Files

- `index.html` — App shell & UI controls
- `style.css` — Dark glassmorphism UI & live camera overlay card styling
- `app.js` — MapLibre GL, deck.gl layers, Supercluster, and live photo overlay projection engine
- `data.js` — Embedded snapshot of Fintraffic traffic cams, OSM speed cams & surveillance cams

## Usage

Open `index.html` directly in a browser or serve locally:

```bash
python3 -m http.server 8000
```
