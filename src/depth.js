import { contours as d3contours } from 'd3-contour';
import { fetchDepthGrid } from './autoroute.js';

/**
 * Seyir haritası (ENC) tarzı derinlik görünümü:
 * - Derinlik bantları (sığ = koyu mavi, derin = beyaz), güvenlik derinliği vurgulu
 * - Derinlik eğrileri ve etiketleri
 * - Dokunulan noktanın derinliği
 * Veri: EMODnet Bathymetry (görünen alan için indirilir).
 */
const LEVELS = [2, 5, 10, 20, 30, 50, 100, 200, 500, 1000, 2000];
const MIN_ZOOM = 8;
const EMPTY = { type: 'FeatureCollection', features: [] };

export class DepthLayer {
  constructor({ map, settings, onStatus }) {
    this.map = map;
    this.settings = settings;
    this.onStatus = onStatus || (() => {});
    this.grid = null;
    this.key = '';
    this.ctrl = null;
    this.timer = null;
    this.image = null; // { url, coordinates }
    this.contours = EMPTY;
    map.on('moveend', () => this.schedule());
    // Kıyı çizgisine göre kırp: yeni karolar gelince yeniden çiz
    map.on('idle', () => { if (this.grid && this.enabled && this.dirtyClip) { this.dirtyClip = false; this._render(this.grid); } });
    map.on('moveend', () => { this.dirtyClip = true; });
  }

  get enabled() { return this.settings.depth !== false; }

  /* Katmanları stil yüklenince ekle (sembol katmanlarının altına) */
  addLayers(dark) {
    const map = this.map;
    this.dark = dark;
    if (map.getSource('depth-img')) return;
    const before = map.getStyle().layers.find((l) => l.type === 'symbol')?.id;
    const vis = this.enabled ? 'visible' : 'none';
    const blank = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    map.addSource('depth-img', { type: 'image', url: this.image?.url || blank, coordinates: this.image?.coordinates || [[0, 0.001], [0.001, 0.001], [0.001, 0], [0, 0]] });
    map.addLayer({ id: 'depth-img', type: 'raster', source: 'depth-img', layout: { visibility: vis }, paint: { 'raster-opacity': 0.92, 'raster-fade-duration': 150, 'raster-resampling': 'linear' } }, before);
    map.addSource('depth-contours', { type: 'geojson', data: this.contours });
    const c = dark ? '#5fa8c8' : '#5b8db8';
    map.addLayer({
      id: 'depth-contours', type: 'line', source: 'depth-contours', layout: { visibility: vis, 'line-join': 'round' },
      paint: {
        'line-color': ['case', ['get', 'safety'], dark ? '#e6f4ff' : '#0b2545', c],
        'line-width': ['interpolate', ['linear'], ['zoom'], 9, ['case', ['get', 'safety'], 1.6, 0.5], 14, ['case', ['get', 'safety'], 2.6, 1.1]],
        'line-opacity': 0.85,
      },
    }, before);
    map.addLayer({
      id: 'depth-labels', type: 'symbol', source: 'depth-contours', minzoom: 10,
      layout: {
        visibility: vis, 'symbol-placement': 'line', 'symbol-spacing': 260,
        'text-field': ['get', 'label'], 'text-font': ['Noto Sans Regular'], 'text-size': 11,
        'text-keep-upright': true, 'text-max-angle': 30,
      },
      paint: { 'text-color': dark ? '#bfe3f5' : '#2c5f8a', 'text-halo-color': dark ? '#0b2545' : '#ffffff', 'text-halo-width': 1.5 },
    });
    if (this.enabled) this.schedule(0);
  }

  setEnabled(on) {
    this.settings.depth = on;
    for (const id of ['depth-img', 'depth-contours', 'depth-labels']) {
      if (this.map.getLayer(id)) this.map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
    }
    if (on) this.schedule(0);
  }

  /** Güvenlik derinliği değişince yeniden boya */
  restyle() { if (this.grid) this._render(this.grid); }

  schedule(delay = 350) {
    clearTimeout(this.timer);
    if (!this.enabled) return;
    this.timer = setTimeout(() => this.update(), delay);
  }

  async update() {
    const map = this.map;
    if (map.getZoom() < MIN_ZOOM) { this.onStatus('Derinlik için yakınlaş'); return; }
    const b = map.getBounds();
    const padX = (b.getEast() - b.getWest()) * 0.15, padY = (b.getNorth() - b.getSouth()) * 0.15;
    const box = [b.getWest() - padX, b.getSouth() - padY, b.getEast() + padX, b.getNorth() + padY];
    // Mevcut veri görünen alanı kapsıyor ve çözünürlük yeterliyse yeniden indirme
    if (this.grid && this._covers(this.grid, b) && this.gridZoom >= Math.floor(map.getZoom())) return;
    const key = box.map((v) => v.toFixed(3)).join(',');
    if (key === this.key) return;
    this.key = key;
    this.ctrl?.abort();
    this.ctrl = new AbortController();
    this.onStatus('Derinlik yükleniyor…');
    try {
      const grid = await fetchDepthGrid(box, this.ctrl.signal);
      this.grid = grid;
      this.gridZoom = Math.floor(map.getZoom());
      this._render(grid);
      this.onStatus('');
    } catch (err) {
      if (err.name === 'AbortError') return;
      this.key = '';
      this.onStatus(err.message || 'Derinlik verisi alınamadı');
    }
  }

  _covers(g, b) {
    return g.west <= b.getWest() && g.east >= b.getEast() && g.south <= b.getSouth() && g.north >= b.getNorth();
  }

  /** Belirli bir noktadaki derinlik (m, pozitif = su derinliği) */
  depthAt(lng, lat) {
    const g = this.grid;
    if (!g || lng < g.west || lng > g.east || lat < g.south || lat > g.north) return null;
    const x = Math.min(g.width - 1, Math.floor(((lng - g.west) / (g.east - g.west)) * g.width));
    const y = Math.min(g.height - 1, Math.floor(((g.north - lat) / (g.north - g.south)) * g.height));
    const v = g.data[y * g.width + x];
    return Number.isNaN(v) ? null : -v;
  }

  _palette() {
    const S = this.settings.draft + this.settings.safety; // güvenlik derinliği
    const day = [
      [0, [74, 140, 200]],     // çok sığ (güvenlik derinliğinin yarısından az)
      [S / 2, [112, 172, 222]],
      [S, [168, 208, 236]],    // güvenlik derinliği sonrası: açık mavi
      [Math.max(S * 2, 10), [204, 229, 245]],
      [Math.max(S * 4, 20), [228, 242, 250]],
      [50, [244, 250, 253]],   // derin su: neredeyse beyaz (ENC gibi)
    ];
    const night = [
      [0, [24, 70, 120]], [S / 2, [20, 58, 100]], [S, [14, 46, 82]],
      [Math.max(S * 2, 10), [11, 38, 68]], [Math.max(S * 4, 20), [9, 31, 56]], [50, [8, 25, 45]],
    ];
    return { bands: this.dark ? night : day, S };
  }

  _render(g) {
    const { width: W, height: H, data } = g;
    const { bands, S } = this._palette();
    // 2 kat büyütüp çift doğrusal enterpolasyon: bant kenarları yumuşak ama net
    const K = Math.max(1, Math.min(8, Math.round(1400 / Math.max(W, H))));
    const cw = W * K, ch = H * K;
    const canvas = document.createElement('canvas');
    canvas.width = cw; canvas.height = ch;
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(cw, ch);
    const px = img.data;
    // Haritanın su poligonları (kıyı çizgisi); varsa kara/su ayrımını onlar belirler
    const water = this.map.getSource('openmaptiles') ? this.map.querySourceFeatures('openmaptiles', { sourceLayer: 'water' }) : [];
    const coastFromMap = water.length > 0;
    const at = (x, y) => data[Math.min(H - 1, Math.max(0, y)) * W + Math.min(W - 1, Math.max(0, x))];
    for (let y = 0; y < ch; y++) {
      const fy = (y + 0.5) / K - 0.5, y0 = Math.floor(fy), ty = fy - y0;
      for (let x = 0; x < cw; x++) {
        const fx = (x + 0.5) / K - 0.5, x0 = Math.floor(fx), tx = fx - x0;
        const a = at(x0, y0), b = at(x0 + 1, y0), c = at(x0, y0 + 1), d = at(x0 + 1, y0 + 1);
        if (Number.isNaN(a) || Number.isNaN(b) || Number.isNaN(c) || Number.isNaN(d)) continue;
        const v = (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
        if (v >= 0 && !coastFromMap) continue; // kara: şeffaf
        const depth = Math.max(0, -v);         // kıyı haritadan kırpılacak; ortalanmış kıyı hücreleri en sığ renkte
        let col = bands[0][1];
        for (const [lim, rgb] of bands) if (depth >= lim) col = rgb;
        const i = (y * cw + x) * 4;
        px[i] = col[0]; px[i + 1] = col[1]; px[i + 2] = col[2]; px[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    // Derinlik hücreleri (~115 m) kıyıda karaya taşmasın: haritanın su poligonlarıyla kırp
    if (coastFromMap) {
      const sx = cw / (g.east - g.west), sy = ch / (g.north - g.south);
      const vb = this.map.getBounds();
      const mask = document.createElement('canvas');
      mask.width = cw; mask.height = ch;
      const m = mask.getContext('2d');
      m.fillStyle = m.strokeStyle = '#000';
      // Her poligon ayrı doldurulur: komşu karoların örtüşen kenarları birbirini silmesin
      for (const f of water) {
        const geom = f.geometry;
        const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.type === 'MultiPolygon' ? geom.coordinates : [];
        for (const poly of polys) {
          m.beginPath();
          for (const ring of poly) {
            ring.forEach(([x, y], k) => { const X = (x - g.west) * sx, Y = (g.north - y) * sy; k ? m.lineTo(X, Y) : m.moveTo(X, Y); });
            m.closePath();
          }
          m.fill('evenodd');
        }
      }
      // Görünen alanın dışında karo yüklenmemiş olabilir: orayı kırpma
      const vx0 = (vb.getWest() - g.west) * sx, vy0 = (g.north - vb.getNorth()) * sy;
      const vx1 = (vb.getEast() - g.west) * sx, vy1 = (g.north - vb.getSouth()) * sy;
      m.beginPath();
      m.rect(0, 0, cw, ch);
      m.rect(vx0, vy0, vx1 - vx0, vy1 - vy0);
      m.fill('evenodd');
      ctx.globalCompositeOperation = 'destination-in';
      ctx.drawImage(mask, 0, 0);
      ctx.globalCompositeOperation = 'source-over';
    }
    const coordinates = [[g.west, g.north], [g.east, g.north], [g.east, g.south], [g.west, g.south]];
    this.image = { url: canvas.toDataURL('image/png'), coordinates };
    this.map.getSource('depth-img')?.updateImage(this.image);

    // Derinlik eğrileri (marching squares); derinlik pozitif olacak şekilde
    const vals = new Float64Array(W * H);
    for (let i = 0; i < W * H; i++) { const v = data[i]; vals[i] = Number.isNaN(v) ? 0 : -v; }
    const levels = [...new Set([...LEVELS, +S.toFixed(1)])].sort((p, q) => p - q);
    const dx = (g.east - g.west) / W, dy = (g.north - g.south) / H;
    const tf = ([x, y]) => [+(g.west + x * dx).toFixed(6), +(g.north - y * dy).toFixed(6)];
    const features = [];
    for (const c of d3contours().size([W, H]).smooth(true).thresholds(levels)(vals)) {
      if (!c.coordinates.length) continue;
      const lines = [];
      for (const poly of c.coordinates) for (const ring of poly) {
        // Izgara kenarı boyunca uzanan yapay parçaları at
        let cur = [];
        for (const pt of ring) {
          const edge = pt[0] <= 0.5 || pt[1] <= 0.5 || pt[0] >= W - 0.5 || pt[1] >= H - 0.5;
          if (edge) { if (cur.length > 6) lines.push(cur.map(tf)); cur = []; } else cur.push(pt);
        }
        if (cur.length > 6) lines.push(cur.map(tf));
      }
      if (!lines.length) continue;
      const safety = Math.abs(c.value - S) < 0.01;
      features.push({
        type: 'Feature',
        properties: { depth: c.value, label: `${c.value} m`, safety },
        geometry: { type: 'MultiLineString', coordinates: lines },
      });
    }
    this.contours = { type: 'FeatureCollection', features };
    this.map.getSource('depth-contours')?.setData(this.contours);
  }

  /** Lejant için bant listesi */
  legend() {
    const { bands, S } = this._palette();
    return bands.map(([lim, rgb], i) => {
      const next = bands[i + 1]?.[0];
      const f = (n) => (n % 1 ? n.toFixed(1) : String(n));
      return { color: `rgb(${rgb.join(',')})`, label: next === undefined ? `${f(lim)} m +` : `${f(lim)}–${f(next)} m`, safety: lim === S };
    });
  }
}
