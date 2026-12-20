import { contours as d3contours } from 'd3-contour';
import { fetchDepthGrid } from './autoroute.js';
import { t } from './i18n.js';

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
    // Kıyı çizgisine göre kırpma: yalnızca görünüm belirgin değiştiyse ya da kıyı karoları
    // son çizimden sonra geldiyse yeniden çiz. (GPS takibinde harita her saniye kayar;
    // her seferinde yeniden hesaplamak telefonda haritanın kendisini kilitler.)
    map.on('idle', () => {
      if (!this.grid || !this.enabled || !this.dirtyClip) return;
      if (!this._viewChanged()) { this.dirtyClip = false; return; }
      const wait = 3000 - (Date.now() - (this.lastRender || 0));
      if (wait > 0) { clearTimeout(this.clipTimer); this.clipTimer = setTimeout(() => map.triggerRepaint(), wait); return; }
      this.dirtyClip = false;
      this._render(this.grid);
    });
    map.on('moveend', () => { this.dirtyClip = true; });
    map.on('data', (e) => { if (e.sourceId === 'openmaptiles' && e.tile) { this.dirtyClip = true; this.newTiles = true; } });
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
    // Önce taban harita görünsün; ek veriler ilk 'idle' sonrasında
    const go = () => { if (this.enabled) this.schedule(0); };
    // GPS takibinde harita hiç 'idle' olmayabilir: en geç 2,5 sn sonra başla
    if (map._hydronIdle) go();
    else { let done = false; const fire = () => { if (done) return; done = true; map._hydronIdle = true; go(); }; map.once('idle', fire); setTimeout(fire, 2500); }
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

  /** Son çizimden beri görünüm belirgin değişti mi (yakınlık ya da çeyrek ekran kayma) */
  _viewChanged() {
    if (this.newTiles) return true;
    const v = this.lastView;
    if (!v) return true;
    const m = this.map, c = m.getCenter(), b = m.getBounds();
    if (Math.abs(m.getZoom() - v.z) >= 0.5) return true;
    return Math.abs(c.lng - v.lng) > (b.getEast() - b.getWest()) * 0.25 || Math.abs(c.lat - v.lat) > (b.getNorth() - b.getSouth()) * 0.25;
  }

  _covers(g, b) {
    return g.west <= b.getWest() && g.east >= b.getEast() && g.south <= b.getSouth() && g.north >= b.getNorth();
  }

  /** Belirli bir noktadaki derinlik (m, pozitif = su derinliği) */
  depthAt(lng, lat) {
    const q = this.pix;
    if (q && lng >= q.west && lng <= q.east && lat >= q.south && lat <= q.north) {
      const x = Math.min(q.cw - 1, Math.floor(((lng - q.west) / (q.east - q.west)) * q.cw));
      const y = Math.min(q.ch - 1, Math.floor(((q.north - lat) / (q.north - q.south)) * q.ch));
      const d = q.depth[y * q.cw + x];
      if (!Number.isNaN(d)) return { depth: d, estimated: !!q.est[y * q.cw + x] };
    }
    const g = this.grid;
    if (!g || lng < g.west || lng > g.east || lat < g.south || lat > g.north) return null;
    const x = Math.min(g.width - 1, Math.floor(((lng - g.west) / (g.east - g.west)) * g.width));
    const y = Math.min(g.height - 1, Math.floor(((g.north - lat) / (g.north - g.south)) * g.height));
    const v = g.data[y * g.width + x];
    return Number.isNaN(v) ? null : { depth: -v, estimated: false };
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
    this.lastRender = Date.now();
    this.newTiles = false;
    { const c = this.map.getCenter(); this.lastView = { lng: c.lng, lat: c.lat, z: this.map.getZoom() }; }
    // Piksel bütçesi: telefonda tek çizim ~0,7 MP'yi geçmesin
    const K = Math.max(1, Math.min(8, Math.round(1400 / Math.max(W, H)), Math.floor(Math.sqrt(700000 / (W * H)))));
    const cw = W * K, ch = H * K, N = cw * ch;
    const canvas = document.createElement('canvas');
    canvas.width = cw; canvas.height = ch;
    const ctx = canvas.getContext('2d');
    const at = (x, y) => data[Math.min(H - 1, Math.max(0, y)) * W + Math.min(W - 1, Math.max(0, x))];

    // 1) Haritanın su poligonlarından deniz maskesi (gerçek kıyı çizgisi)
    const water = this.map.getSource('openmaptiles') ? this.map.querySourceFeatures('openmaptiles', { sourceLayer: 'water' }) : [];
    const coastFromMap = water.length > 0;
    let sea = null;
    if (coastFromMap) {
      const sx = cw / (g.east - g.west), sy = ch / (g.north - g.south);
      const vb = this.map.getBounds();
      const mask = document.createElement('canvas');
      mask.width = cw; mask.height = ch;
      const m = mask.getContext('2d', { willReadFrequently: true });
      m.fillStyle = '#000';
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
      // Görünen alanın dışında karo yüklenmemiş olabilir: orayı deniz say
      const vx0 = (vb.getWest() - g.west) * sx, vy0 = (g.north - vb.getNorth()) * sy;
      const vx1 = (vb.getEast() - g.west) * sx, vy1 = (g.north - vb.getSouth()) * sy;
      m.beginPath();
      m.rect(0, 0, cw, ch);
      m.rect(vx0, vy0, vx1 - vx0, vy1 - vy0);
      m.fill('evenodd');
      const md = m.getImageData(0, 0, cw, ch).data;
      sea = new Uint8Array(N);
      for (let i = 0; i < N; i++) sea[i] = md[i * 4 + 3] > 127 ? 1 : 0;
    }

    // 2) Ölçülmüş derinlik: yalnızca su hücreleri (v < 0) karıştırılır
    const depth = new Float32Array(N).fill(NaN);
    for (let y = 0; y < ch; y++) {
      const fy = (y + 0.5) / K - 0.5, y0 = Math.floor(fy), ty = fy - y0;
      for (let x = 0; x < cw; x++) {
        const fx = (x + 0.5) / K - 0.5, x0 = Math.floor(fx), tx = fx - x0;
        let ws = 0, vs = 0, nan = false;
        for (const [v, w] of [[at(x0, y0), (1 - tx) * (1 - ty)], [at(x0 + 1, y0), tx * (1 - ty)], [at(x0, y0 + 1), (1 - tx) * ty], [at(x0 + 1, y0 + 1), tx * ty]]) {
          if (Number.isNaN(v)) { nan = true; break; }
          if (v < 0) { ws += w; vs += w * v; }
        }
        if (!nan && ws >= 0.5) depth[y * cw + x] = -vs / ws;
      }
    }

    // 3) Kaynak verinin kıyısı kaba ve eski (~115 m hücre): haritada deniz olup veride
    //    kara/0 görünen şerit, gerçek kıyıdan (0 m) en yakın ölçüme doğru tahmin edilir.
    //    Tahmin bilerek sığ tarafta kalır.
    const est = new Uint8Array(N);
    if (sea) {
      const dv = chamfer(cw, ch, (i) => !Number.isNaN(depth[i]) && sea[i]);
      const dl = chamfer(cw, ch, (i) => !sea[i]);
      for (let i = 0; i < N; i++) {
        if (!sea[i] || !Number.isNaN(depth[i]) || dv.src[i] < 0) continue;
        const d0 = depth[dv.src[i]], a = dv.dist[i], c = dl.dist[i];
        depth[i] = d0 * Math.min(1, c / (a + c));
        est[i] = 1;
      }
    }

    // 4) Boya. Tarama aralığı ekranda ~10 px kalsın (görüntü zoom ile gerilir)
    const screenW = Math.abs(this.map.project([g.east, g.north]).x - this.map.project([g.west, g.north]).x) || cw;
    const HP = Math.max(3, Math.round(10 * cw / screenW)), HW = Math.max(1, Math.round(HP * 0.2));
    const img = ctx.createImageData(cw, ch);
    const px = img.data;
    for (let i = 0; i < N; i++) {
      const d = depth[i];
      if (Number.isNaN(d) || (sea && !sea[i])) continue;
      let col = bands[0][1];
      for (const [lim, rgb] of bands) if (d >= lim) col = rgb;
      let f = 1;
      if (est[i]) { const x = i % cw, y = (i / cw) | 0; if ((x + y) % HP < HW) f = this.dark ? 1.35 : 0.86; } // tahmini: ince tarama
      px[i * 4] = Math.min(255, col[0] * f); px[i * 4 + 1] = Math.min(255, col[1] * f); px[i * 4 + 2] = Math.min(255, col[2] * f); px[i * 4 + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    this.pix = { depth, est, cw, ch, west: g.west, east: g.east, north: g.north, south: g.south };
    const coordinates = [[g.west, g.north], [g.east, g.north], [g.east, g.south], [g.west, g.south]];
    this.image = { url: canvas.toDataURL('image/png'), coordinates };
    this.map.getSource('depth-img')?.updateImage(this.image);

    // Derinlik eğrileri (marching squares); derinlik pozitif olacak şekilde
    const vals = new Float64Array(W * H);
    for (let i = 0; i < W * H; i++) { const v = data[i]; vals[i] = Number.isNaN(v) ? 0 : -v; }
    const levels = [...new Set([...LEVELS, +S.toFixed(1)])].sort((p, q) => p - q);
    const dx = (g.east - g.west) / W, dy = (g.north - g.south) / H;
    const tf = ([x, y]) => [+(g.west + x * dx).toFixed(6), +(g.north - y * dy).toFixed(6)];
    // Veride kara/0 olan hücrelere değen eğri parçaları kaynağın kaba kıyısını çizer: at
    const nearLand = ([px, py]) => {
      const cx = Math.floor(px - 0.5), cy = Math.floor(py - 0.5);
      for (let yy = cy; yy <= cy + 1; yy++) for (let xx = cx; xx <= cx + 1; xx++) {
        if (!(at(xx, yy) < 0)) return true;
      }
      return false;
    };
    const features = [];
    for (const c of d3contours().size([W, H]).smooth(true).thresholds(levels)(vals)) {
      if (!c.coordinates.length) continue;
      const lines = [];
      for (const poly of c.coordinates) for (const ring of poly) {
        // Izgara kenarı boyunca uzanan yapay parçaları at
        let cur = [];
        for (const pt of ring) {
          const edge = pt[0] <= 0.5 || pt[1] <= 0.5 || pt[0] >= W - 0.5 || pt[1] >= H - 0.5 || nearLand(pt);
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
    const est = this.dark ? ['#0e2e52', '#13406f'] : ['#a8d0ec', '#90b3cb'];
    const nodata = { color: `repeating-linear-gradient(45deg, ${est[1]} 0 2px, ${est[0]} 2px 7px)`, label: t('Tahmini (kıyıya yakın)'), safety: false };
    return [...bands.map(([lim, rgb], i) => {
      const next = bands[i + 1]?.[0];
      const f = (n) => (n % 1 ? n.toFixed(1) : String(n));
      return { color: `rgb(${rgb.join(',')})`, label: next === undefined ? `${f(lim)} m +` : `${f(lim)}–${f(next)} m`, safety: lim === S };
    }), nodata];
  }
}

/** İki geçişli yaklaşık öklid uzaklık dönüşümü (piksel); en yakın kaynak pikselin indeksini de taşır */
function chamfer(w, h, isSrc) {
  const N = w * h, dist = new Float32Array(N), src = new Int32Array(N);
  for (let i = 0; i < N; i++) { const s = isSrc(i); dist[i] = s ? 0 : 1e9; src[i] = s ? i : -1; }
  const D = Math.SQRT2;
  const relax = (i, j, c) => { if (src[j] >= 0 && dist[j] + c < dist[i]) { dist[i] = dist[j] + c; src[i] = src[j]; } };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (x > 0) relax(i, i - 1, 1);
    if (y > 0) { relax(i, i - w, 1); if (x > 0) relax(i, i - w - 1, D); if (x < w - 1) relax(i, i - w + 1, D); }
  }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const i = y * w + x;
    if (x < w - 1) relax(i, i + 1, 1);
    if (y < h - 1) { relax(i, i + w, 1); if (x < w - 1) relax(i, i + w + 1, D); if (x > 0) relax(i, i + w - 1, D); }
  }
  return { dist, src };
}
