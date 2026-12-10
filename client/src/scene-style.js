// Estilo de escena: cartografía real de OpenStreetMap (teselas vectoriales OpenFreeMap)
// dibujada como una maqueta de papel: suelo arena, parques verdes suaves, mosaico urbano
// y edificios en bloques 3D. Ortofoto PNOA (IGN) opcional.

export const DEM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const PNOA =
  'https://www.ign.es/wmts/pnoa-ma?layer=OI.OrthoimageCoverage&style=default&tilematrixset=GoogleMapsCompatible' +
  '&Service=WMTS&Request=GetTile&Version=1.0.0&Format=image/jpeg&TileMatrix={z}&TileCol={x}&TileRow={y}';

// Paleta de los bloques: crema, ocre, terracota suave y gris piedra
export const BLOCK_TONES = ['#efe7d8', '#e6d9c3', '#dccbb0', '#d4bf9f', '#cfae8f', '#c9c6bf', '#e9e0cf', '#d8c3a3'];
const blockColor = ['match', ['%', ['coalesce', ['id'], ['round', ['*', ['coalesce', ['get', 'render_height'], 6], 13]]], 8],
  ...BLOCK_TONES.slice(0, 7).flatMap((c, i) => [i, c]), BLOCK_TONES[7]];

const LABEL = { 'text-color': '#38424c', 'text-halo-color': 'rgba(248,244,234,0.92)', 'text-halo-width': 1.6, 'text-halo-blur': 0.5 };

export function sceneStyle() {
  return {
    version: 8,
    glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
    sources: {
      omt: { type: 'vector', url: 'https://tiles.openfreemap.org/planet', attribution: '<a href="https://openfreemap.org">OpenFreeMap</a> © <a href="https://www.openmaptiles.org/">OpenMapTiles</a>' },
      pnoa: { type: 'raster', tiles: [PNOA], tileSize: 256, maxzoom: 20, attribution: 'PNOA © <a href="https://www.ign.es">IGN</a>' },
      dem: { type: 'raster-dem', tiles: [DEM_URL], encoding: 'terrarium', tileSize: 256, maxzoom: 14, attribution: 'Elevación: Terrarium (AWS Open Data)' },
      // fuente aparte para el sombreado (MapLibre recomienda no compartirla con el terreno 3D)
      demhs: { type: 'raster-dem', tiles: [DEM_URL], encoding: 'terrarium', tileSize: 256, maxzoom: 13 },
    },
    sky: {
      'sky-color': '#cfdde6',
      'horizon-color': '#efe8d8',
      'fog-color': '#ece5d4',
      'sky-horizon-blend': 0.7,
      'horizon-fog-blend': 0.6,
      'fog-ground-blend': 0.35,
      'atmosphere-blend': 0,
    },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-pattern': 'tx-paper' } },
      { id: 'pnoa', type: 'raster', source: 'pnoa', layout: { visibility: 'none' }, paint: { 'raster-saturation': -0.1, 'raster-contrast': -0.05 } },

      // Coberturas naturales
      { id: 'lc-farm', type: 'fill', source: 'omt', 'source-layer': 'landcover', filter: ['==', ['get', 'class'], 'farmland'], paint: { 'fill-pattern': 'tx-farm', 'fill-opacity': 0.9 } },
      { id: 'lc-scrub', type: 'fill', source: 'omt', 'source-layer': 'landcover', filter: ['match', ['get', 'subclass'], ['scrub', 'heath'], true, false], paint: { 'fill-pattern': 'tx-scrub', 'fill-opacity': 0.85 } },
      { id: 'lc-grass', type: 'fill', source: 'omt', 'source-layer': 'landcover', filter: ['all', ['==', ['get', 'class'], 'grass'], ['!', ['match', ['get', 'subclass'], ['scrub', 'heath'], true, false]]], paint: { 'fill-pattern': 'tx-grass', 'fill-opacity': 0.8 } },
      { id: 'lc-wood', type: 'fill', source: 'omt', 'source-layer': 'landcover', filter: ['==', ['get', 'class'], 'wood'], paint: { 'fill-pattern': 'tx-wood', 'fill-opacity': 0.95 } },
      { id: 'lc-sand', type: 'fill', source: 'omt', 'source-layer': 'landcover', filter: ['match', ['get', 'class'], ['sand', 'rock'], true, false], paint: { 'fill-color': '#e9dfc6' } },

      {
        id: 'hillshade', type: 'hillshade', source: 'demhs',
        paint: { 'hillshade-exaggeration': 0.3, 'hillshade-shadow-color': '#6f6550', 'hillshade-highlight-color': '#fffaf0', 'hillshade-accent-color': '#6f6550' },
      },

      // Tejido urbano: mosaico de manzanas visto de lejos; de cerca mandan los bloques 3D
      {
        id: 'lu-city', type: 'fill', source: 'omt', 'source-layer': 'landuse',
        filter: ['match', ['get', 'class'], ['residential', 'suburb', 'quarter', 'neighbourhood', 'commercial', 'retail'], true, false],
        paint: { 'fill-pattern': 'tx-city', 'fill-opacity': ['interpolate', ['linear'], ['zoom'], 10, 0.55, 13, 0.9, 15, 0.5, 16, 0.25] },
      },
      { id: 'lu-industrial', type: 'fill', source: 'omt', 'source-layer': 'landuse', filter: ['match', ['get', 'class'], ['industrial', 'railway', 'garages'], true, false], paint: { 'fill-color': '#d9d6d0', 'fill-opacity': 0.9 } },
      { id: 'lu-civic', type: 'fill', source: 'omt', 'source-layer': 'landuse', filter: ['match', ['get', 'class'], ['school', 'university', 'hospital', 'college', 'stadium', 'pitch', 'cemetery'], true, false], paint: { 'fill-color': '#e2dccd', 'fill-opacity': 0.9 } },

      // Parques: verde liso con borde difuminado
      { id: 'park', type: 'fill', source: 'omt', 'source-layer': 'park', paint: { 'fill-pattern': 'tx-grass', 'fill-opacity': 0.92 } },
      { id: 'park-soft', type: 'line', source: 'omt', 'source-layer': 'park', paint: { 'line-color': '#7aab61', 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1, 16, 6], 'line-blur': ['interpolate', ['linear'], ['zoom'], 10, 1, 16, 6], 'line-opacity': 0.6 } },

      // Agua
      { id: 'water', type: 'fill', source: 'omt', 'source-layer': 'water', paint: { 'fill-color': '#7fb0dc' } },
      { id: 'water-edge', type: 'line', source: 'omt', 'source-layer': 'water', paint: { 'line-color': '#6a9fd0', 'line-width': 1.2, 'line-blur': 1 } },
      {
        id: 'waterway', type: 'line', source: 'omt', 'source-layer': 'waterway',
        filter: ['match', ['get', 'class'], ['river', 'canal', 'stream'], true, false],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#4f95d6', 'line-width': ['interpolate', ['exponential', 1.4], ['zoom'], 9, ['match', ['get', 'class'], 'river', 1.6, 0.5], 16, ['match', ['get', 'class'], 'river', 6, 2]] },
      },

      // Red viaria: líneas grises lisas, sin bordes
      {
        id: 'road-minor', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 13,
        filter: ['match', ['get', 'class'], ['minor', 'service'], true, false],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#9b9a95', 'line-width': ['interpolate', ['exponential', 1.5], ['zoom'], 13, 0.4, 17, 4], 'line-opacity': 0.85 },
      },
      {
        id: 'road-mid', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 10,
        filter: ['match', ['get', 'class'], ['secondary', 'tertiary'], true, false],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#86878a', 'line-width': ['interpolate', ['exponential', 1.5], ['zoom'], 10, 0.6, 17, 7] },
      },
      {
        id: 'road-major', type: 'line', source: 'omt', 'source-layer': 'transportation',
        filter: ['match', ['get', 'class'], ['motorway', 'trunk', 'primary'], true, false],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#6f7275', 'line-width': ['interpolate', ['exponential', 1.5], ['zoom'], 8, 0.8, 17, 10] },
      },
      {
        id: 'rail', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 11,
        filter: ['==', ['get', 'class'], 'rail'],
        paint: { 'line-color': '#8b8478', 'line-width': 1, 'line-dasharray': [3, 2] },
      },

      // Edificios del mapa base como bloques (en la zona de trabajo los tapan los propios)
      {
        id: 'blocks', type: 'fill-extrusion', source: 'omt', 'source-layer': 'building', minzoom: 13.5,
        paint: {
          'fill-extrusion-color': blockColor,
          'fill-extrusion-height': ['interpolate', ['linear'], ['zoom'], 13.5, 0, 14.5, ['coalesce', ['get', 'render_height'], 8]],
          'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
          'fill-extrusion-opacity': 1,
          'fill-extrusion-vertical-gradient': true,
        },
      },

      { id: 'boundary', type: 'line', source: 'omt', 'source-layer': 'boundary', filter: ['all', ['<=', ['get', 'admin_level'], 4], ['!=', ['get', 'maritime'], 1]], paint: { 'line-color': '#8a8273', 'line-width': 1, 'line-dasharray': [4, 3] } },

      // Rótulos: municipios siempre; barrios y calles solo al acercarse
      {
        id: 'lbl-street', type: 'symbol', source: 'omt', 'source-layer': 'transportation_name', minzoom: 15,
        filter: ['match', ['get', 'class'], ['primary', 'secondary', 'tertiary', 'minor', 'trunk'], true, false],
        layout: { 'symbol-placement': 'line', 'text-field': ['coalesce', ['get', 'name:es'], ['get', 'name']], 'text-font': ['Noto Sans Regular'], 'text-size': ['interpolate', ['linear'], ['zoom'], 15, 10, 18, 13], 'text-max-angle': 30, 'text-padding': 8 },
        paint: { ...LABEL, 'text-color': '#4a525a' },
      },
      {
        id: 'lbl-suburb', type: 'symbol', source: 'omt', 'source-layer': 'place', minzoom: 13,
        filter: ['match', ['get', 'class'], ['suburb', 'neighbourhood', 'quarter', 'hamlet'], true, false],
        layout: { 'text-field': ['coalesce', ['get', 'name:es'], ['get', 'name']], 'text-font': ['Noto Sans Regular'], 'text-size': 11, 'text-transform': 'uppercase', 'text-letter-spacing': 0.12, 'text-max-width': 8 },
        paint: { ...LABEL, 'text-color': '#5b636b' },
      },
      {
        id: 'lbl-town', type: 'symbol', source: 'omt', 'source-layer': 'place',
        filter: ['match', ['get', 'class'], ['city', 'town', 'village'], true, false],
        layout: {
          'text-field': ['coalesce', ['get', 'name:es'], ['get', 'name']],
          'text-font': ['Noto Sans Bold'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 8, ['match', ['get', 'class'], 'city', 15, 'town', 11, 10], 14, ['match', ['get', 'class'], 'city', 22, 'town', 16, 14]],
          'text-max-width': 8,
        },
        paint: { ...LABEL, 'text-color': '#2b333b', 'text-halo-width': 2 },
      },
    ],
  };
}
