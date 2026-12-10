# Fuego Urbano · Simulador táctico de incendios (Comunidad de Madrid)

Visor web que simula la propagación de un incendio en cualquier punto de la Comunidad de Madrid y calcula rutas de acceso para las dotaciones y rutas de evacuación que evitan las calles alcanzadas por el fuego.

## Arranque

Requisitos: Node.js 20 o superior y conexión a internet (los datos se descargan de servicios abiertos).

```bash
npm install
npm run dev        # API en :8787 + visor en http://localhost:5173
```

Modo producción (un solo proceso):

```bash
npm run build
npm start          # http://localhost:8787
```

Escenario de demostración: botón «Cargar ejemplo: incendio real» o `http://localhost:5173/?ejemplo`. Reproduce el incendio de la Sierra Oeste del 23 de julio de 2026 con su meteorología real y lo compara con el perímetro quemado.

Tests del motor y de las rutas: `npm test`.

> Una zona nueva de 10 km queda lista para simular en 2-3 segundos: usos del suelo, agua, vías y edificios salen de las teselas vectoriales de OpenFreeMap (CDN). Hidrantes y red viaria llegan después desde Overpass, en segundo plano. Todo queda en caché en `server/.cache/` (las teselas, una a una), así que zonas vecinas o solapadas se cargan al instante. Si las teselas no responden, la zona se prepara solo con Overpass, que es más lento.

## Uso

| Tecla | Acción |
| --- | --- |
| `F` | Colocar foco (arrastrable). El primer foco prepara la zona de trabajo |
| `C` | Dibujar cortafuegos: clic por vértice, doble clic o `Intro` para cerrar |
| `Z` | Mover la zona de trabajo |
| `S` | Simular |
| `Espacio` | Reproducir / pausar la línea temporal |
| `←` `→` | ±1 minuto (`Mayús`: ±10) |
| `G` | Cámara: seguir el fuego (al simular se activa sola) |
| `1` `2` `3` | Vista en planta, oblicua o rasante |
| `H` | Ocultar o mostrar los paneles (vista limpia) |
| `Supr` | Borrar el último foco o cortafuegos |
| `?` | Ayuda |

Flujo: foco (elige el tipo), meteorología (en vivo o ajustada a mano), cortafuegos opcionales, simular y recorrer T+0 a T+180. Al simular, la cámara baja en planta sobre el foco, se inclina y sigue al frente; cualquier gesto con el ratón devuelve el control. «Despachar T+xx» recalcula las rutas con salida en el minuto que marca la línea temporal.

### Incendios reales

La sección 03 lista los incendios de la temporada en la Comunidad de Madrid según EFFIS (Copernicus), con selector de año (2016 en adelante). Con ▶ la aplicación:

1. Dibuja el perímetro quemado real (línea granate discontinua).
2. Coloca los focos: los conocidos en los incendios destacados y, en el resto, uno estimado en el extremo del perímetro de donde venía el viento.
3. Carga la meteorología real hora a hora de ese día (Open-Meteo histórico). El viento y la humedad cambian durante la simulación.
4. Prepara una zona que abarque el incendio (hasta 30 km) y simula hasta 24 h.
5. Compara simulación y realidad celda a celda: coincidencia (índice de Jaccard, IoU), parte del área real alcanzada (sensibilidad) y parte del área simulada que de verdad ardió (precisión).

EFFIS da el perímetro final, y un incendio grande dura días: la comparación mide cuánto del incendio real explica la simulación en su horizonte. Los focos de los destacados son aproximados (no hay coordenadas oficiales publicadas). Es la base para calibrar el modelo (actividad A10).

### Tipos de foco

| Tipo | Ejemplos | Cómo arranca en la simulación |
| --- | --- | --- |
| Vegetación | colilla, quema agrícola, chispa de maquinaria, rayo | un punto en el minuto 0 |
| Estructural | cocina, cortocircuito, estufa o brasero | prende el edificio más cercano (a menos de 40 m) y sale al exterior en el minuto 8 |
| Explosión | bombona de butano, fuga de gas, depósito de combustible | prende todo en 40 m a la redonda y lanza 6 pavesas a favor del viento (minutos 1 a 4) |

El tipo solo cambia el arranque: después el fuego avanza con el mismo modelo. Los parámetros están en `IGNITION_TYPES` (`server/lib/scenario.js`).

La escena ocupa toda la pantalla: cartografía real de OSM dibujada como una maqueta (suelo de papel, parques verdes, mosaico urbano y edificios en bloques 3D sobre el relieve) y los controles flotan en paneles de cristal. Las llamas, el humo, el frente incandescente y la cicatriz quemada se dibujan en la GPU. Necesita un navegador con WebGL2 y, para ir fluido, aceleración gráfica.

## Arquitectura

```
client/          Visor (Vite + MapLibre GL, JS sin framework)
  src/main.js        estado, herramientas, paneles, línea temporal
  src/scene-style.js estilo de escena sobre teselas vectoriales OpenFreeMap, PNOA, relieve
  src/textures.js    texturas procedurales (suelo, mosaico urbano, arbolado)
  src/fire-ground.js shader del suelo: cicatriz, frente incandescente, brasas, previsión
  src/flames.js      capa WebGL de llamas y humo (planos con fuego procedural)
  src/camera.js      cámara cinematográfica y vistas predefinidas
  src/widgets.js     brújula de viento y gráficas
server/          API Node (Express)
  lib/zone.js        malla de combustible, edificios, hidrantes, red viaria
  lib/vtiles.js      lectura de teselas vectoriales OpenFreeMap (usos del suelo y edificios)
  lib/realfires.js   incendios reales: perímetros EFFIS, meteorología histórica, foco estimado
  lib/fire.js        motor de propagación (autómata celular)
  lib/roads.js       grafo viario y Dijkstra dependiente del tiempo
  lib/scenario.js    métricas, isócronas y rutas de un escenario
  lib/context.js     límite de la CAM, parques de bomberos, Open-Meteo
  test/              tests (node --test)
```

### API

| Método | Ruta | Descripción |
| --- | --- | --- |
| GET | `/api/stations` | Parques de bomberos de la CAM (OSM) |
| GET | `/api/boundary` | Límite de la Comunidad de Madrid |
| GET | `/api/weather?lat&lon` | Viento, humedad y temperatura actuales |
| GET | `/api/fires?year` | Incendios del año en la CAM (perímetros EFFIS) |
| GET | `/api/fires/:id` | Escenario para reproducir: perímetro, focos, meteorología horaria y zona |
| POST | `/api/zones` | Prepara una zona `{lat, lon, sizeKm (2-30), cellM}` (asíncrono) |
| GET | `/api/zones/:id` | Progreso y resultado de la preparación |
| GET | `/api/zones/:id/buildings` | Edificios en GeoJSON |
| POST | `/api/simulate` | `{zoneId, ignitions: [{lon, lat, type}], firebreaks, weather, weatherSeries?, horizon (≤1440), compareFireId?}` |
| POST | `/api/routes` | Recalcula rutas `{simId, tDispatch}` |

## Modelo de propagación

Autómata celular de tiempo continuo sobre una malla regular (15, 25 o 40 m) de 3 a 30 km de lado y horizonte de hasta 24 h. La malla tiene como mucho 640 × 640 celdas: en zonas grandes la celda se agranda sola (30 km → 47 m) para que cada simulación siga tardando menos de medio segundo. Cada celda recibe un combustible derivado de OSM (pasto, matorral, arbolado, cultivo, tejido urbano, edificación, industrial, parque, agua, vías principales, suelo desnudo). El tiempo de llegada del fuego se calcula como camino mínimo sobre una vecindad de 16 celdas. La velocidad entre celdas es:

```
v = v0(combustible) · f_humedad(HR, T) · f_viento(velocidad, ángulo) · f_pendiente(ángulo)
```

- `f_viento = exp(0,055 · U · cos θ)`, con tope ×20
- `f_pendiente = exp(0,05 · grados)`, ladera arriba acelera y ladera abajo frena
- `f_humedad = exp(−0,03 · (HR − 30)) · (1 + 0,015 · (T − 25))`
- Los cortafuegos, el agua y las celdas no combustibles bloquean el paso, también en diagonal.
- Con meteorología horaria (incendios reales), cada celda usa el viento, la humedad y la temperatura de la hora en que empieza a arder.

Los coeficientes son orientativos y deben calibrarse con incendios históricos (actividad A10 del plan). El modelo solo genera pavesas en los focos de tipo explosión; no simula saltos de fuego a distancia durante la propagación.

### Rutas

- Acceso: Dijkstra dependiente del tiempo desde los 4 parques más cercanos. Una calle queda vetada si el fuego llega a ella antes del paso del vehículo más 5 minutos de margen. El destino es el primer punto seguro a menos de 150 m del frente. Incluye 2 minutos de salida.
- Evacuación: desde las zonas habitadas amenazadas (una por sector cardinal) hasta el primer punto a más de 500 m de cualquier celda que vaya a arder dentro del horizonte.
- Los vehículos de emergencia respetan el sentido único solo en vías con calzadas separadas (autovías, nacionales, primarias y glorietas).

## Datos abiertos y licencias

- © colaboradores de OpenStreetMap, ODbL (usos del suelo, edificios, viales, parques, hidrantes)
- OpenMapTiles / OpenFreeMap: teselas vectoriales de OSM para la escena y para la malla de combustible y los edificios
- IGN/CNIG: ortofoto PNOA (WMTS, OGC/INSPIRE)
- Open-Meteo (meteorología actual e histórica)
- EFFIS, Copernicus Emergency Management Service (perímetros de zonas quemadas)
- Teselas de elevación Terrarium (AWS Open Data)

## Limitaciones conocidas

- Herramienta de apoyo a la planificación: no sustituye el criterio del mando ni los modelos operativos oficiales.
- La cobertura de hidrantes en OSM es irregular según el municipio.
- Meteorología constante durante toda la simulación.
- Las zonas y simulaciones se guardan en memoria: se pierden al reiniciar el servidor (los datos descargados siguen en caché).
