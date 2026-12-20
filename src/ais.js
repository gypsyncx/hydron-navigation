import * as maplibregl from 'maplibre-gl';
import { t } from './i18n.js';
import { distanceNm, bearing, destination } from './geo.js';

/**
 * AIS hedefleri: gemi ikonları, bilgi kartı ve yaklaşma (CPA/TCPA) uyarısı.
 * Veri kaynağından bağımsızdır: kaynak `update(target)` çağırır.
 * Kaynak: teknedeki AIS alıcısı, Signal K sunucusu üzerinden (varsayılan kapalı).
 */
const STALE_MS = 10 * 60000;        // 10 dk güncellenmeyen hedef silinir
const CPA_WARN_NM = 0.5;            // bu mesafeden yakın geçecekse uyar
const TCPA_WARN_MIN = 20;           // ... ve bu süre içinde

// AIS gemi tipi kodu → sınıf
export function shipClass(type) {
  const n = Number(type) || 0;
  if (n === 30) return 'fishing';
  if (n === 36 || n === 37) return 'pleasure';
  if (n >= 60 && n < 70) return 'passenger';
  if (n >= 70 && n < 80) return 'cargo';
  if (n >= 80 && n < 90) return 'tanker';
  if ((n >= 31 && n <= 35) || (n >= 50 && n < 60)) return 'special';
  return 'other';
}
const COLORS = { cargo: '#34c759', tanker: '#ff3b30', passenger: '#0a84ff', fishing: '#ff9500', pleasure: '#af52de', special: '#0fa3b1', other: '#8e8e93' };
const LABELS = { cargo: 'Kargo', tanker: 'Tanker', passenger: 'Yolcu', fishing: 'Balıkçı', pleasure: 'Gezi teknesi', special: 'Hizmet / römorkör', other: 'Diğer' };

/** Basit düzlem yaklaşımıyla CPA (nm) ve TCPA (dk). own/target: { lngLat, sog, cog } */
export function cpa(own, tg) {
  const lat0 = (own.lngLat[1] * Math.PI) / 180;
  const px = (tg.lngLat[0] - own.lngLat[0]) * 60 * Math.cos(lat0), py = (tg.lngLat[1] - own.lngLat[1]) * 60;
  const vel = (sog, cog) => (sog > 0.2 && cog != null ? [sog * Math.sin((cog * Math.PI) / 180), sog * Math.cos((cog * Math.PI) / 180)] : [0, 0]);
  const [ox, oy] = vel(own.sog || 0, own.cog), [tx, ty] = vel(tg.sog || 0, tg.cog);
  const vx = tx - ox, vy = ty - oy, v2 = vx * vx + vy * vy;
  if (v2 < 1e-6) return { cpa: Math.hypot(px, py), tcpa: null };
  const tH = -(px * vx + py * vy) / v2;
  if (tH <= 0) return { cpa: Math.hypot(px, py), tcpa: null }; // uzaklaşıyor
  return { cpa: Math.hypot(px + vx * tH, py + vy * tH), tcpa: tH * 60 };
}

export class AisLayer {
  constructor({ map, settings, getOwn }) {
    this.map = map;
    this.settings = settings;
    this.getOwn = getOwn; // () => { lngLat, sog, cog } | null
    this.targets = new Map();
    this.source = null;
    this.timer = setInterval(() => this._tick(), 2000);
    map.on('click', 'ais', (e) => this._popup(e.features[0].properties.mmsi));
    map.on('mouseenter', 'ais', () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', 'ais', () => { map.getCanvas().style.cursor = ''; });
  }

  get mode() { return this.settings.ais === 'signalk' ? 'signalk' : 'off'; }

  addLayers(dark) {
    const map = this.map;
    if (map.getSource('ais')) return;
    for (const [k, c] of Object.entries(COLORS)) {
      if (!map.hasImage(`ship-${k}`)) map.addImage(`ship-${k}`, shipIcon(c, true), { pixelRatio: 2 });
      if (!map.hasImage(`shipst-${k}`)) map.addImage(`shipst-${k}`, shipIcon(c, false), { pixelRatio: 2 });
    }
    const g0 = this._geo();
    map.addSource('ais', { type: 'geojson', data: g0.pts });
    if (!map.getSource('ais-vec')) map.addSource('ais-vec', { type: 'geojson', data: g0.vec });
    const vis = this.mode !== 'off' ? 'visible' : 'none';
    map.addLayer({ id: 'ais-warn', type: 'circle', source: 'ais', filter: ['get', 'danger'], layout: { visibility: vis },
      paint: { 'circle-radius': 18, 'circle-color': 'rgba(255,59,48,0.15)', 'circle-stroke-color': '#ff3b30', 'circle-stroke-width': 2 } });
    map.addLayer({ id: 'ais-vector', type: 'line', source: 'ais-vec', layout: { visibility: vis }, paint: { 'line-color': dark ? '#ffffff' : '#0b2545', 'line-width': 1.2, 'line-dasharray': [2, 2], 'line-opacity': 0.6 } });
    map.addLayer({
      id: 'ais', type: 'symbol', source: 'ais',
      layout: {
        visibility: vis,
        'icon-image': ['get', 'icon'], 'icon-rotate': ['get', 'rot'], 'icon-rotation-alignment': 'map', 'icon-allow-overlap': true,
        'icon-size': ['interpolate', ['linear'], ['zoom'], 8, 0.6, 13, 1],
        'text-field': ['step', ['zoom'], '', 12, ['get', 'name']], 'text-font': ['Noto Sans Regular'], 'text-size': 10.5,
        'text-offset': [0, 1.6], 'text-anchor': 'top', 'text-optional': true,
      },
      paint: { 'text-color': dark ? '#ffffff' : '#0b2545', 'text-halo-color': dark ? '#0b2545' : '#ffffff', 'text-halo-width': 1.4 },
    });
  }

  setMode(mode) {
    this.settings.ais = mode;
    this.source?.stop();
    this.source = null;
    this.targets.clear();
    for (const id of ['ais', 'ais-warn', 'ais-vector']) if (this.map.getLayer(id)) this.map.setLayoutProperty(id, 'visibility', mode !== 'off' ? 'visible' : 'none');
    if (mode === 'signalk' && this.settings.aisUrl) this.source = new SignalKSource(this, this.settings.aisUrl, (st) => { this.status = st; this.onStatus?.(st); });
    this._refresh();
  }

  start() { if (this.mode !== 'off' && !this.source) this.setMode(this.mode); }

  /** Kaynaklar çağırır: { mmsi, lngLat, sog, cog, heading, name, type, destination } */
  update(tg) {
    const cur = this.targets.get(tg.mmsi) || {};
    this.targets.set(tg.mmsi, { ...cur, ...tg, time: Date.now() });
  }

  _tick() {
    const now = Date.now();
    for (const [k, v] of this.targets) if (now - v.time > STALE_MS) this.targets.delete(k);
    this._refresh();
  }

  _assess(tg) {
    const own = this.getOwn();
    if (!own) return null;
    const r = cpa(own, tg);
    return { ...r, dist: distanceNm(own.lngLat, tg.lngLat), brg: bearing(own.lngLat, tg.lngLat), danger: r.tcpa != null && r.cpa < CPA_WARN_NM && r.tcpa < TCPA_WARN_MIN };
  }

  _geo() {
    const features = [], vec = [];
    for (const tg of this.targets.values()) {
      const cls = shipClass(tg.type);
      const moving = tg.sog > 0.5 && tg.cog != null;
      const a = this._assess(tg);
      features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: tg.lngLat },
        properties: { mmsi: tg.mmsi, icon: `${moving ? 'ship' : 'shipst'}-${cls}`, rot: tg.heading ?? tg.cog ?? 0, name: tg.name || String(tg.mmsi), danger: !!a?.danger } });
      // 6 dakikalık rota vektörü
      if (moving) vec.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [tg.lngLat, destination(tg.lngLat, tg.cog, tg.sog * 0.1)] } });
    }
    return { pts: { type: 'FeatureCollection', features }, vec: { type: 'FeatureCollection', features: vec } };
  }

  _refresh() {
    const map = this.map;
    const g = this._geo();
    map.getSource('ais')?.setData(g.pts);
    map.getSource('ais-vec')?.setData(g.vec);
    this.dangerCount = g.pts.features.filter((f) => f.properties.danger).length;
    this.onDanger?.(this.dangerCount);
    if (this.pop?.isOpen() && this.popMmsi) this._popup(this.popMmsi, true);
  }

  _popup(mmsi, refresh = false) {
    const tg = this.targets.get(Number(mmsi)) || this.targets.get(mmsi);
    if (!tg) { this.pop?.remove(); return; }
    const cls = shipClass(tg.type);
    const a = this._assess(tg);
    const el = document.createElement('div');
    el.className = 'fuel-pop';
    const title = document.createElement('div'); title.className = 'fp-title'; title.textContent = tg.name || `MMSI ${tg.mmsi}`;
    const sub = document.createElement('div'); sub.className = 'fp-sub'; sub.textContent = `${t(LABELS[cls])} · MMSI ${tg.mmsi}`;
    el.append(title, sub);
    const row = (k, v, warn) => {
      const r = document.createElement('div'); r.className = 'fp-row' + (warn ? ' warn' : '');
      const s = document.createElement('span'); s.textContent = k;
      const b = document.createElement('b'); b.textContent = v;
      r.append(s, b); el.append(r);
    };
    row(t('Hız / rota'), `${(tg.sog ?? 0).toFixed(1)} kn · ${tg.cog != null ? Math.round(tg.cog) + '°' : '---'}`);
    if (tg.destination) row(t('Varış yeri'), tg.destination);
    if (a) {
      row(t('Mesafe / kerteriz'), `${a.dist.toFixed(2)} nm · ${Math.round(a.brg)}°`);
      row('CPA / TCPA', a.tcpa == null ? t('Uzaklaşıyor') : `${a.cpa.toFixed(2)} nm · ${Math.round(a.tcpa)} ${t('dk')}`, a.danger);
    }
    const note = document.createElement('div'); note.className = 'fp-note';
    note.textContent = t('Son güncelleme {s} sn önce', { s: Math.round((Date.now() - tg.time) / 1000) });
    el.append(note);
    if (refresh && this.pop) { this.pop.setLngLat(tg.lngLat).setDOMContent(el); return; }
    this.pop?.remove();
    this.popMmsi = tg.mmsi;
    this.pop = new maplibregl.Popup({ offset: 16, closeButton: false, className: 'glass-popup', maxWidth: '260px' }).setLngLat(tg.lngLat).setDOMContent(el).addTo(this.map);
  }
}

/**
 * Teknedeki AIS: Signal K sunucusunun WebSocket akışı (ör. Raspberry Pi + AIS alıcı).
 * Uygulama https üzerinden açıldığı için tarayıcı yalnızca wss:// bağlantıya izin verir.
 */
const RAD = 180 / Math.PI;
class SignalKSource {
  constructor(layer, url, onStatus) {
    this.layer = layer;
    this.url = url;
    this.onStatus = onStatus || (() => {});
    this.stopped = false;
    this.retry = 0;
    this.connect();
  }
  connect() {
    if (this.stopped) return;
    let u = this.url.trim().replace(/\/+$/, '');
    if (!/^wss?:\/\//i.test(u)) u = 'wss://' + u;
    if (!/\/signalk\//.test(u)) u += '/signalk/v1/stream';
    u += (u.includes('?') ? '&' : '?') + 'subscribe=none';
    this.onStatus('connecting');
    let ws;
    try { ws = new WebSocket(u); } catch { this.onStatus('error'); return this._again(); }
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.onStatus('open');
      const paths = ['navigation.position', 'navigation.courseOverGroundTrue', 'navigation.speedOverGround', 'navigation.headingTrue', 'name', '', 'design.aisShipType', 'navigation.destination.commonName'];
      ws.send(JSON.stringify({ context: 'vessels.*', subscribe: paths.map((path) => ({ path, period: 2000, policy: 'instant' })) }));
    };
    ws.onmessage = (ev) => {
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.self) { this.self = msg.self; return; }
      if (!msg.updates || !msg.context) return;
      if (msg.context === 'vessels.self' || msg.context === this.self) return; // kendi teknemiz
      const mm = /mmsi:(\d+)/.exec(msg.context);
      if (!mm) return;
      const tg = { mmsi: Number(mm[1]) };
      for (const u of msg.updates) for (const v of u.values || []) {
        const val = v.value;
        switch (v.path) {
          case 'navigation.position': if (val && val.longitude != null) tg.lngLat = [val.longitude, val.latitude]; break;
          case 'navigation.courseOverGroundTrue': if (val != null) tg.cog = (val * RAD + 360) % 360; break;
          case 'navigation.speedOverGround': if (val != null) tg.sog = val * 1.943844; break;
          case 'navigation.headingTrue': if (val != null) tg.heading = (val * RAD + 360) % 360; break;
          case 'name': if (val) tg.name = String(val); break;
          case '': if (val?.name) tg.name = String(val.name); break;
          case 'design.aisShipType': if (val?.id != null) tg.type = val.id; break;
          case 'navigation.destination.commonName': if (val) tg.destination = String(val); break;
        }
      }
      const known = this.layer.targets.get(tg.mmsi);
      if (tg.lngLat || known) this.layer.update(tg);
    };
    ws.onerror = () => this.onStatus('error');
    ws.onclose = () => { if (!this.stopped) { this.onStatus('closed'); this._again(); } };
  }
  _again() {
    if (this.stopped) return;
    const wait = Math.min(30000, 2000 * 2 ** this.retry++);
    this.timer = setTimeout(() => this.connect(), wait);
  }
  stop() { this.stopped = true; clearTimeout(this.timer); try { this.ws?.close(); } catch {} }
}

/** Gemi simgesi: hareket ediyorsa sivri gövde, duruyorsa daire */
function shipIcon(color, moving) {
  const s = 48;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const g = c.getContext('2d');
  g.fillStyle = color; g.strokeStyle = '#fff'; g.lineWidth = 3; g.lineJoin = 'round';
  g.beginPath();
  if (moving) { g.moveTo(24, 4); g.lineTo(36, 40); g.lineTo(24, 33); g.lineTo(12, 40); g.closePath(); } else g.arc(24, 24, 10, 0, Math.PI * 2);
  g.fill(); g.stroke();
  return g.getImageData(0, 0, s, s);
}
