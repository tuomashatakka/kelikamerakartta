# Kelikamerakartta

Suomen liikennekamerat (Fintraffic Kelikamerat) ja peltipoliisit 3D-kartalla (**deck.gl** + **MapLibre GL**).

**Live demo:** https://tuomashatakka.github.io/kelikamerakartta/

## Features

- **Minimal Map-First UI:**
  - Single floating search pill (with quick Finnish city jumps when empty) + 4 quick filter pills (`Photos`, `Traffic`, `Speed`, `3D`) and a compact options popover (`Dark` / `Light` / `Satellite`, speed limit filters, surveillance, heatmap, refresh, 15 km radar scan, GeoJSON/GPX export).
- **Full Touch & Mobile Support:**
  - Non-blocking live photo overlays: 1-finger pan, 2-finger pinch-zoom, rotate, and 2-finger 3D tilt work smoothly even when starting gestures directly over camera photo cards.
  - Touch-adaptive `deck.gl` picking radius, safe-area insets (`viewport-fit=cover`), `100dvh` layout, 44px+ tap targets, zero sticky hover states, and GPS **My Location** button.
  - Long-press anywhere on the map (or right-click on desktop) to scan all cameras within 15 km.
  - Native-feeling draggable bottom sheet on mobile with a touch-swipeable live photo carousel.
  - Fullscreen lightbox with pinch-to-zoom, double-tap zoom, pan, swipe left/right between camera views, and swipe-down to dismiss.
- **Persistent Photo Archive & Timestamps:**
  - Every camera photo viewed is stored permanently in IndexedDB (`Blob` + exact capture timestamp) across browser sessions — even after Digitraffic expires images after 24 hours.
  - Real capture timestamps (`measuredTime` / `Last-Modified`) displayed on every photo: map cards, tooltips, camera sheet carousel, history filmstrip, speed-cam preview, and fullscreen lightbox.
  - Touch-scrollable **Saved History** filmstrip in the camera sheet & History mode in the fullscreen lightbox to scrub through all previously stored snapshots.
  - Smart rate-limit protection: skips network downloads whenever IndexedDB already holds the latest `measuredTime`, defers map card fetches until panning settles, lazy-loads carousel angles, caps concurrent fetches, and backs off cleanly on HTTP 429 while serving saved photos.

## Files

- `index.html` — Minimal map-first UI & lightbox shell
- `style.css` — Touch-first dark glassmorphism styling, mobile bottom sheet & safe areas
- `app.js` — MapLibre GL, deck.gl layers, non-blocking photo overlays & touch gesture engines
- `data.js` — Embedded snapshot of Fintraffic traffic cams, OSM speed cams & surveillance cams

## Usage

Open `index.html` directly or serve locally:

```bash
python3 -m http.server 8000
```
