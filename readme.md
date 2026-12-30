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
- **Live Fintraffic & OSM Data:**
  - Live `weathercam.digitraffic.fi` camera images overlaid on the 3D map, inline preset cycling, automatic 5-minute refresh, and embedded snapshot for instant startup.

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
