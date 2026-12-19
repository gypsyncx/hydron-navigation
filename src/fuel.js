import * as maplibregl from 'maplibre-gl';
import { t, LANG } from './i18n.js';

/**
 * Marina yakıt istasyonları (OpenStreetMap / Overpass).
 * - Deniz yakıt iskeleleri: waterway=fuel, seamark small_craft_facility=fuel_station, amenity=fuel + boat=yes
 * - Marina içindeki/yanındaki istasyonlar: leisure=marina'ya 150 m içindeki amenity=fuel
 * Yakıt tipi: fuel:diesel / fuel:marine_diesel → dizel, fuel:octane_* → benzin.
 * OSM'de tip çoğu zaman girilmemiş; kullanıcı kendi cihazında düzeltebilir.
 */
const OVERPASS = 'https://overpass-api.de/api/interpreter';
const TILE = 0.5;                 // derece; her karo bir kez sorgulanır
const TTL = 7 * 24 * 3600000;     // önbellek: 7 gün
const MIN_ZOOM = 8.5;
const EMPTY = { type: 'FeatureCollection', features: [] };

export class FuelLayer {
  constructor({ map, settings, onRouteTo }) {
    this.map = map;
    this.settings = settings;
    this.onRouteTo = onRouteTo;
    this.stations = new Map();
    this.user = JSON.parse(localStorage.getItem('hydron.fuel.user') || '{}');
    this.loading = new Set();
    this.timer = null;
    map.on('moveend', () => this.schedule());
    map.on('click', 'fuel', (e) => this._popup(e.features[0]));
    map.on('mouseenter', 'fuel', () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', 'fuel', () => { map.getCanvas().style.cursor = ''; });
  }

  get enabled() { return this.settings.fuel !== false; }

  addLayers(dark) {
    const map = this.map;
    if (map.getSource('fuel')) return;
    const P = LANG === 'tr' ? 'B' : 'P'; // Benzin / Petrol
    for (const [id, color, txt] of [['fuel-d', '#0b2545', 'D'], ['fuel-b', '#34c759', P], ['fuel-db', '#0fa3b1', `D/${P}`], ['fuel-u', '#8e8e93', '?']]) {
      if (!map.hasImage(id)) map.addImage(id, pumpIcon(color, txt), { pixelRatio: 2 });
    }
    map.addSource('fuel', { type: 'geojson', data: this._geo() });
    map.addLayer({
      id: 'fuel', type: 'symbol', source: 'fuel', minzoom: 7,
      layout: {
        visibility: this.enabled ? 'visible' : 'none',
        'icon-image': ['get', 'icon'], 'icon-size': 1, 'icon-allow-overlap': true,
        'text-field': ['step', ['zoom'], '', 11, ['get', 'label']], 'text-font': ['Noto Sans Bold'], 'text-size': 11,
        'text-offset': [0, 1.7], 'text-anchor': 'top', 'text-optional': true,
      },
      paint: { 'text-color': dark ? '#ffffff' : '#0b2545', 'text-halo-color': dark ? '#0b2545' : '#ffffff', 'text-halo-width': 1.5 },
    });
    if (this.enabled) this.schedule(0);
  }

  setEnabled(on) {
    this.settings.fuel = on;
    if (this.map.getLayer('fuel')) this.map.setLayoutProperty('fuel', 'visibility', on ? 'visible' : 'none');
    if (on) this.schedule(0);
  }

  schedule(delay = 600) {
    clearTimeout(this.timer);
    if (!this.enabled) return;
    this.timer = setTimeout(() => this.update(), delay);
  }

  async update() {
    const map = this.map;
    if (map.getZoom() < MIN_ZOOM) return;
    const b = map.getBounds();
    const tiles = [];
    for (let y = Math.floor(b.getSouth() / TILE); y <= Math.floor(b.getNorth() / TILE); y++) {
      for (let x = Math.floor(b.getWest() / TILE); x <= Math.floor(b.getEast() / TILE); x++) tiles.push([x, y]);
    }
    if (tiles.length > 16) return;
    await Promise.all(tiles.map(([x, y]) => this._loadTile(x, y)));
    this._refresh();
  }

  async _loadTile(x, y) {
    const key = `hydron.fuel.${x}.${y}`;
    try {
      const c = JSON.parse(localStorage.getItem(key) || 'null');
      if (c && Date.now() - c.at < TTL) { c.items.forEach((s) => this.stations.set(s.id, s)); return; }
    } catch {}
    if (this.loading.has(key)) return;
    this.loading.add(key);
    const bb = `(${y * TILE},${x * TILE},${(y + 1) * TILE},${(x + 1) * TILE})`;
    // Hızlı sorgu: marinalar ve tüm akaryakıt noktaları; marinaya yakınlık tarayıcıda hesaplanır
    const q = `[out:json][timeout:30];(nwr["waterway"="fuel"]${bb};nwr["seamark:small_craft_facility:category"~"fuel"]${bb};nwr["amenity"="fuel"]${bb};nwr["leisure"="marina"]${bb};);out center tags;`;
    try {
      const res = await fetch(OVERPASS, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
      if (!res.ok) throw new Error(res.status);
      const j = await res.json();
      const marinas = j.elements.filter((e) => e.tags?.leisure === 'marina').map((e) => [e.lon ?? e.center?.lon, e.lat ?? e.center?.lat]);
      const near = (ll) => marinas.some(([x, y]) => Math.hypot((x - ll[0]) * Math.cos((y * Math.PI) / 180), y - ll[1]) * 111320 < 350);
      const items = j.elements.filter((e) => e.tags?.leisure !== 'marina').map(parseStation)
        .filter((st) => st && (st.marine || near(st.lngLat)));
      items.forEach((s) => this.stations.set(s.id, s));
      try { localStorage.setItem(key, JSON.stringify({ at: Date.now(), items })); } catch {}
    } catch (err) {
      console.warn('fuel', err);
    } finally {
      this.loading.delete(key);
    }
  }

  _types(s) {
    const u = this.user[s.id];
    return u ? { diesel: !!u.diesel, petrol: !!u.petrol, user: true } : { diesel: s.diesel, petrol: s.petrol, user: false };
  }

  _geo() {
    const features = [];
    for (const s of this.stations.values()) {
      const ty = this._types(s);
      const icon = ty.diesel && ty.petrol ? 'fuel-db' : ty.diesel ? 'fuel-d' : ty.petrol ? 'fuel-b' : 'fuel-u';
      const label = ty.diesel && ty.petrol ? `${t('Dizel')} · ${t('Benzin')}` : ty.diesel ? t('Dizel') : ty.petrol ? t('Benzin') : t('Tip bilinmiyor');
      features.push({ type: 'Feature', properties: { id: s.id, icon, label }, geometry: { type: 'Point', coordinates: s.lngLat } });
    }
    return { type: 'FeatureCollection', features };
  }

  _refresh() { this.map.getSource('fuel')?.setData(this._geo()); }

  _popup(f) {
    const s = this.stations.get(f.properties.id);
    if (!s) return;
    const ty = this._types(s);
    const el = document.createElement('div');
    el.className = 'fuel-pop';
    const title = document.createElement('div');
    title.className = 'fp-title';
    title.textContent = s.name || t('Yakıt istasyonu');
    const sub = document.createElement('div');
    sub.className = 'fp-sub';
    sub.textContent = [s.brand, s.marine ? t('Deniz yakıt iskelesi') : t('Marina yanında (kara istasyonu olabilir)')].filter(Boolean).join(' · ');
    const types = document.createElement('div');
    types.className = 'fp-types';
    const mk = (key, label) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fp-chip' + (ty[key] ? ' on' : '');
      b.textContent = label;
      b.onclick = () => {
        const cur = this._types(s);
        this.user[s.id] = { diesel: cur.diesel, petrol: cur.petrol, [key]: !cur[key] };
        localStorage.setItem('hydron.fuel.user', JSON.stringify(this.user));
        this._refresh();
        this._popup(f);
      };
      return b;
    };
    types.append(mk('diesel', t('Dizel')), mk('petrol', t('Benzin')));
    const note = document.createElement('div');
    note.className = 'fp-note';
    note.textContent = ty.user ? t('Yakıt tipini sen işaretledin (bu cihazda saklanır)')
      : ty.diesel || ty.petrol ? t('Kaynak: OpenStreetMap') : t('OpenStreetMap’te yakıt tipi girilmemiş; biliyorsan işaretle');
    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'fp-go';
    go.textContent = t('Buraya otomatik rota');
    go.onclick = () => { this.pop?.remove(); this.onRouteTo?.(s.lngLat); };
    el.append(title, sub, types, note, go);
    this.pop?.remove();
    this.pop = new maplibregl.Popup({ offset: 16, closeButton: false, className: 'glass-popup', maxWidth: '260px' }).setLngLat(s.lngLat).setDOMContent(el).addTo(this.map);
  }
}

function parseStation(e) {
  const tg = e.tags || {};
  const lat = e.lat ?? e.center?.lat, lon = e.lon ?? e.center?.lon;
  if (lat == null) return null;
  const yes = (k) => tg[k] && tg[k] !== 'no';
  const diesel = yes('fuel:diesel') || yes('fuel:marine_diesel') || yes('fuel:GTL_diesel') || yes('fuel:HGV_diesel');
  const petrol = Object.keys(tg).some((k) => /^fuel:(octane_\d+|e5|e10|petrol|gasoline)$/.test(k) && tg[k] !== 'no');
  const marine = tg.waterway === 'fuel' || /fuel/.test(tg['seamark:small_craft_facility:category'] || '') || /yes|only/.test(tg.boat || '');
  return { id: `${e.type[0]}${e.id}`, lngLat: [lon, lat], name: tg.name || tg['addr:housename'] || '', brand: tg.brand || tg.operator || '', diesel, petrol, marine };
}

/** Yuvarlak yakıt pompası simgesi + tip rozeti */
function pumpIcon(color, badge) {
  const s = 64;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const g = c.getContext('2d');
  g.fillStyle = color;
  g.strokeStyle = '#fff';
  g.lineWidth = 5;
  g.beginPath(); g.arc(32, 32, 26, 0, Math.PI * 2); g.fill(); g.stroke();
  // pompa
  g.fillStyle = '#fff';
  g.fillRect(20, 18, 16, 28);
  g.fillStyle = color;
  g.fillRect(23, 21, 10, 8);
  g.strokeStyle = '#fff'; g.lineWidth = 3;
  g.beginPath(); g.moveTo(36, 24); g.lineTo(42, 28); g.lineTo(42, 40); g.stroke();
  // rozet
  g.font = 'bold 15px -apple-system, Segoe UI, Roboto, sans-serif';
  const w = Math.max(20, g.measureText(badge).width + 10);
  g.fillStyle = '#ffffff';
  g.beginPath(); g.roundRect(s - w - 1, 1, w, 20, 10); g.fill();
  g.fillStyle = color;
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(badge, s - w / 2 - 1, 12);
  return g.getImageData(0, 0, s, s);
}
