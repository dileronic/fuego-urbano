// Clases de combustible derivadas de etiquetas OSM.
// ros = velocidad de propagación de referencia (m/min) en llano, sin viento,
// humedad relativa 30 % y 25 °C. Valores orientativos para calibrar (A10).

export const FUELS = [
  { id: 0, key: 'agua', name: 'Agua', ros: 0, color: '#2b5d8a' },
  { id: 1, key: 'via', name: 'Vía principal', ros: 0.05, color: '#8a939c' },
  { id: 2, key: 'edificio', name: 'Edificación', ros: 0.9, color: '#9a8f82' },
  { id: 3, key: 'urbano', name: 'Tejido urbano', ros: 0.6, color: '#b7aca0' },
  { id: 4, key: 'industrial', name: 'Industrial', ros: 1.1, color: '#8a6a9a' },
  { id: 5, key: 'pasto', name: 'Pasto', ros: 4.0, color: '#d6bf5a' },
  { id: 6, key: 'matorral', name: 'Matorral', ros: 3.2, color: '#a8933c' },
  { id: 7, key: 'forestal', name: 'Arbolado', ros: 1.6, color: '#4f8a46' },
  { id: 8, key: 'parque', name: 'Parque urbano', ros: 0.9, color: '#6f9d5c' },
  { id: 9, key: 'cultivo', name: 'Cultivo', ros: 2.6, color: '#c2a24e' },
  { id: 10, key: 'cortafuegos', name: 'Cortafuegos', ros: 0, color: '#1f2937' },
  { id: 11, key: 'desnudo', name: 'Suelo desnudo', ros: 0.15, color: '#cfc5b8' },
  { id: 12, key: 'sinclasificar', name: 'Sin clasificar', ros: 2.0, color: '#bdb79c' },
];

export const F = Object.fromEntries(FUELS.map((f) => [f.key.toUpperCase(), f.id]));

// Prioridad de pintado: cuanto mayor, más tarde se pinta (queda encima).
const RULES = [
  // [prioridad, combustible, predicado(tags)]
  [1, F.CULTIVO, (t) => ['farmland', 'vineyard', 'orchard', 'plant_nursery'].includes(t.landuse)],
  [1, F.PASTO, (t) => ['grass', 'meadow', 'greenfield', 'village_green', 'recreation_ground'].includes(t.landuse) || t.natural === 'grassland'],
  [1, F.MATORRAL, (t) => ['scrub', 'heath'].includes(t.natural)],
  [1, F.FORESTAL, (t) => t.landuse === 'forest' || t.natural === 'wood'],
  [1, F.DESNUDO, (t) => ['bare_rock', 'sand', 'scree', 'shingle'].includes(t.natural) || ['quarry', 'landfill', 'construction', 'brownfield', 'railway'].includes(t.landuse)],
  [2, F.URBANO, (t) => ['residential', 'commercial', 'retail', 'education', 'institutional', 'religious', 'civic', 'garages', 'military'].includes(t.landuse)],
  [2, F.INDUSTRIAL, (t) => ['industrial', 'depot', 'port'].includes(t.landuse)],
  [3, F.PARQUE, (t) => ['park', 'garden', 'golf_course', 'cemetery', 'allotments'].includes(t.leisure) || ['cemetery', 'allotments'].includes(t.landuse)],
  [3, F.DESNUDO, (t) => ['pitch', 'track', 'stadium'].includes(t.leisure) || t.aeroway === 'runway' || t.aeroway === 'apron'],
  [4, F.AGUA, (t) => t.natural === 'water' || t.waterway === 'riverbank' || ['reservoir', 'basin'].includes(t.landuse) || t.leisure === 'swimming_pool'],
];

export function classifyArea(tags) {
  if (!tags) return null;
  let best = null;
  for (const [prio, fuel, pred] of RULES) {
    if (pred(tags) && (!best || prio >= best.prio)) best = { prio, fuel };
  }
  return best;
}

// Anchura aproximada (m) de las vías que se pintan como barrera en la malla.
export const ROAD_WIDTH = {
  motorway: 32,
  trunk: 28,
  primary: 20,
  secondary: 16,
  motorway_link: 10,
  trunk_link: 10,
  primary_link: 10,
};
