import { fetchConditions, hourIndex, level, LEVEL_COLORS } from './weather.js';

const EMPTY = { type: 'FeatureCollection', features: [] };

/** Haritada rüzgâr / dalga / akıntı okları */
export class FlowLayer {
  constructor({ map, settings, onStatus }) {
    this.map = map;
    this.settings = settings;
    this.onStatus = onStatus || (() => {});
    this.data = null;      // fetchConditions sonucu (ızgara)
    this.view = null;      // verinin alındığı görünüm
    this.ctrl = null;
    this.timer = null;
    map.on('moveend', () => this.schedule());
  }

  get mode() { return this.settings.wxMode || 'off'; }

  addLayers(dark) {
    const map = this.map;
    if (map.getSource('flow')) return;
    if (!map.hasImage('flow-arrow')) map.addImage('flow-arrow', arrowImage(), { sdf: true, pixelRatio: 2 });
    map.addSource('flow', { type: 'geojson', data: EMPTY });
    map.addLayer({
      id: 'flow', type: 'symbol', source: 'flow',
      layout: {
        'icon-image': 'flow-arrow', 'icon-rotate': ['get', 'rot'], 'icon-rotation-alignment': 'map',
        'icon-allow-overlap': true, 'icon-ignore-placement': true,
        'icon-size': ['interpolate', ['linear'], ['get', 'lvl'], 0, 0.75, 3, 1.25],
        'text-field': ['get', 'label'], 'text-font': ['Noto Sans Bold'], 'text-size': 11,
        'text-offset': [0, 1.9], 'text-allow-overlap': true,
      },
      paint: {
        'icon-color': ['match', ['get', 'lvl'], 0, LEVEL_COLORS[0], 1, LEVEL_COLORS[1], 2, LEVEL_COLORS[2], LEVEL_COLORS[3]],
        'icon-halo-color': dark ? '#0b2545' : '#ffffff', 'icon-halo-width': 1.5,
        'text-color': dark ? '#ffffff' : '#0b2545', 'text-halo-color': dark ? '#0b2545' : '#ffffff', 'text-halo-width': 1.5,
      },
    });
    this.render();
    // Önce taban harita görünsün; ek veriler ilk 'idle' sonrasında
    const go = () => { if (this.mode !== 'off') this.schedule(0); };
    // GPS takibinde harita hiç 'idle' olmayabilir: en geç 2,5 sn sonra başla
    if (map._hydronIdle) go();
    else { let done = false; const fire = () => { if (done) return; done = true; map._hydronIdle = true; go(); }; map.once('idle', fire); setTimeout(fire, 2500); }
  }

  setMode(mode) {
    this.settings.wxMode = mode;
    this.render();
    if (mode !== 'off') this.schedule(0);
  }

  setHour(h) { this.hour = h; this.render(); }

  schedule(delay = 500) {
    clearTimeout(this.timer);
    if (this.mode === 'off') return;
    this.timer = setTimeout(() => this.update(), delay);
  }

  async update() {
    const map = this.map;
    const b = map.getBounds();
    const z = map.getZoom();
    // Görünüm çok değişmediyse yeniden indirme
    if (this.view && Math.abs(this.view.z - z) < 0.8 && this.view.b.contains(map.getCenter())) {
      const vb = this.view.b, w = vb.getEast() - vb.getWest();
      if (Math.abs(map.getCenter().lng - vb.getCenter().lng) < w * 0.3) return;
    }
    const canvas = map.getCanvas();
    const aspect = canvas.clientHeight / Math.max(1, canvas.clientWidth);
    const nx = 5, ny = Math.max(4, Math.min(9, Math.round(nx * aspect)));
    const pts = [];
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const fx = (i + 0.5) / nx, fy = 0.12 + ((j + 0.5) / ny) * 0.76; // üst/alt paneller altında kalmasın
      const ll = map.unproject([fx * canvas.clientWidth, fy * canvas.clientHeight]);
      pts.push([ll.lng, ll.lat]);
    }
    this.ctrl?.abort();
    this.ctrl = new AbortController();
    this.onStatus('Deniz verisi yükleniyor…');
    try {
      this.data = await fetchConditions(pts, this.ctrl.signal);
      // Model kara noktalarına da en yakın deniz değerini verir: haritada su olmayan noktaları ele
      const waterLayer = map.getLayer('water') ? ['water'] : null;
      for (const c of this.data) {
        if (!waterLayer) { c.sea = true; continue; }
        const px = map.project(c.lngLat);
        c.sea = map.queryRenderedFeatures([px.x, px.y], { layers: waterLayer }).length > 0;
      }
      this.view = { b, z };
      this.render();
      this.onStatus('');
    } catch (err) {
      if (err.name === 'AbortError') return;
      this.onStatus(err.message);
    }
  }

  render() {
    const src = this.map.getSource('flow');
    if (!src) return;
    if (this.mode === 'off' || !this.data) return src.setData(EMPTY);
    const feats = [];
    for (const c of this.data) {
      const i = hourIndex(c, this.hour || 0);
      if (i < 0 || !c.sea || !c.marineOk || c.waveH[i] == null) continue; // kara noktaları atla
      let v, dir, label, kind;
      if (this.mode === 'wind') { v = c.windV[i]; dir = c.windDir[i] == null ? null : c.windDir[i] + 180; label = v == null ? '' : `${Math.round(v)} kn`; kind = 'wind'; }
      else if (this.mode === 'wave') { v = c.waveH[i]; dir = c.waveDir[i] == null ? null : c.waveDir[i] + 180; label = `${v.toFixed(1)} m`; kind = 'wave'; }
      else { v = c.curV[i]; dir = c.curDir[i]; label = v == null ? '' : `${v.toFixed(1)} kn`; kind = 'current'; }
      if (v == null || dir == null) continue;
      feats.push({ type: 'Feature', properties: { rot: dir % 360, lvl: level(kind, v), label }, geometry: { type: 'Point', coordinates: c.lngLat } });
    }
    src.setData({ type: 'FeatureCollection', features: feats });
  }
}

/** Yukarıyı (kuzeyi) gösteren ok; SDF olarak renklendirilir */
function arrowImage() {
  const s = 64;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const g = c.getContext('2d');
  g.fillStyle = '#000';
  g.beginPath();
  g.moveTo(32, 4); g.lineTo(52, 30); g.lineTo(39, 30); g.lineTo(39, 60); g.lineTo(25, 60); g.lineTo(25, 30); g.lineTo(12, 30);
  g.closePath();
  g.fill();
  return g.getImageData(0, 0, s, s);
}
