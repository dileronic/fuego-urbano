// Cámara cinematográfica: al simular baja en planta sobre el foco, se inclina y sigue
// al frente con un giro lento. Cualquier gesto del usuario le devuelve el control.

const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

export class CameraDirector {
  constructor(map, onChange = () => {}) {
    this.map = map;
    this.onChange = onChange;
    this.following = false;
    this.phase = 'idle';
    this.target = null;
    this.extent = 600;
    for (const ev of ['dragstart', 'rotatestart', 'pitchstart', 'zoomstart', 'boxzoomstart']) {
      map.on(ev, (e) => {
        if (e.originalEvent && this.following) this.stop();
      });
    }
    map.getCanvasContainer().addEventListener('wheel', () => this.following && this.stop(), { passive: true });
  }

  set(following) {
    if (this.following === following) return;
    this.following = following;
    this.onChange(following);
  }

  /** Secuencia de entrada: planta sobre el foco → inclinación hacia el avance → seguimiento. */
  start({ center, headBearing }) {
    this.set(true);
    this.phase = 'intro';
    this.target = center;
    const token = (this.token = Symbol());
    const map = this.map;
    map.flyTo({ center, zoom: 14.6, pitch: 0, bearing: 0, duration: 1600, essential: true, easing: ease });
    // un evento moveend puede venir de la animación anterior interrumpida: se usan tiempos
    setTimeout(() => {
      if (this.token === token && this.following) this.tilt(headBearing, 4200);
    }, 2600);
  }

  tilt(headBearing, duration = 2200) {
    const token = (this.token = Symbol());
    this.phase = 'tilt';
    const map = this.map;
    // la cámara se coloca a espaldas del avance: el fuego se aleja hacia el horizonte
    const bearing = headBearing == null ? map.getBearing() - 25 : headBearing - 20;
    map.easeTo({ center: this.target || map.getCenter(), pitch: 62, bearing, zoom: this.fitZoom(), duration, easing: ease, essential: true });
    setTimeout(() => {
      if (this.token === token && this.following) this.phase = 'follow';
    }, duration + 60);
  }

  resume(headBearing) {
    this.set(true);
    this.tilt(headBearing);
  }

  stop() {
    this.token = null;
    this.phase = 'idle';
    this.set(false);
  }

  /** Planta / oblicua / rasante. */
  preset(kind) {
    this.stop();
    const v = { plan: { pitch: 0 }, oblique: { pitch: 48 }, low: { pitch: 72 } }[kind];
    this.map.easeTo({ ...v, duration: 900, easing: ease });
  }

  fitZoom() {
    const map = this.map;
    const c = map.getCanvas();
    const vmin = Math.min(c.clientWidth, c.clientHeight) || 800;
    const lat = (this.target?.[1] ?? map.getCenter().lat) * (Math.PI / 180);
    const span = Math.max(1500, this.extent * 3.6);
    const z = Math.log2((156543.03 * Math.cos(lat) * vmin) / span);
    return Math.max(13.2, Math.min(15.6, z));
  }

  /** Llamada en cada fotograma con el centro y radio (m) del frente activo. */
  step(dt, target, extentM) {
    if (target) this.target = target;
    if (extentM) this.extent = this.extent + (extentM - this.extent) * Math.min(1, dt * 0.6);
    if (!this.following || this.phase !== 'follow' || !this.target) return;
    const map = this.map;
    const c = map.getCenter();
    const k = 1 - Math.exp(-dt / 2.2);
    const z = map.getZoom();
    map.jumpTo({
      center: [c.lng + (this.target[0] - c.lng) * k, c.lat + (this.target[1] - c.lat) * k],
      zoom: z + (this.fitZoom() - z) * k * 0.5,
      bearing: map.getBearing() + dt * 1.6,
    });
  }
}
