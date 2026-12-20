import * as maplibregl from 'maplibre-gl';
import { t, LANG } from './i18n.js';

/**
 * Marina yakıt istasyonları (OpenStreetMap / Overpass).
 * - Deniz yakıt iskeleleri: waterway=fuel, seamark small_craft_facility=fuel_station, amenity=fuel + boat=yes
 * - Marina içindeki/yanındaki istasyonlar: leisure=marina'ya 150 m içindeki amenity=fuel
 * Yakıt tipi: fuel:diesel / fuel:marine_diesel → dizel, fuel:octane_* → benzin.
 * OSM'de tip çoğu zaman girilmemiş; kullanıcı kendi cihazında düzeltebilir.
 */
// Ana sunucu yoğunken yanıt vermeyebiliyor; ikinci sunucuya geçilir ve çalışan hatırlanır
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'];

async function overpass(q) {
  const pref = Number(localStorage.getItem('hydron.overpass') || 0) % OVERPASS.length;
  const order = [pref, ...OVERPASS.keys()].filter((v, i, a) => a.indexOf(v) === i);
  let last;
  for (const i of order) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 40000);
    try {
      const res = await fetch(OVERPASS[i], { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: ac.signal });
      if (!res.ok) throw new Error(res.status);
      const j = await res.json();
      localStorage.setItem('hydron.overpass', String(i));
      return j;
    } catch (err) {
      last = err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw last;
}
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
    this.harbours = new Map();
    this.user = JSON.parse(localStorage.getItem('hydron.fuel.user') || '{}');
    this.loading = new Set();
    this.timer = null;
    map.on('moveend', () => this.schedule());
    map.on('click', 'fuel', (e) => this._popup(e.features[0]));
    map.on('mouseenter', 'fuel', () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', 'fuel', () => { map.getCanvas().style.cursor = ''; });
    map.on('click', 'harbours', (e) => {
      if (map.queryRenderedFeatures(e.point, { layers: ['fuel'] }).length) return;
      this._harbourPopup(e.features[0]);
    });
    map.on('mouseenter', 'harbours', () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', 'harbours', () => { map.getCanvas().style.cursor = ''; });
  }

  get enabled() { return this.settings.fuel !== false; }
  get harboursOn() { return this.settings.harbours !== false; }

  addLayers(dark) {
    const map = this.map;
    if (map.getSource('fuel')) return;
    const P = LANG === 'tr' ? 'B' : 'P'; // Benzin / Petrol
    for (const [id, color, txt] of [['fuel-d', '#0b2545', 'D'], ['fuel-b', '#34c759', P], ['fuel-db', '#0fa3b1', `D/${P}`], ['fuel-u', '#8e8e93', '?']]) {
      if (!map.hasImage(id)) map.addImage(id, pumpIcon(color, txt), { pixelRatio: 2 });
    }
    if (!map.hasImage('harbour-m')) map.addImage('harbour-m', harbourIcon('#0fa3b1', 'anchor'), { pixelRatio: 2 });
    if (!map.hasImage('harbour-f')) map.addImage('harbour-f', harbourIcon('#0b2545', 'fish'), { pixelRatio: 2 });
    map.addSource('harbours', { type: 'geojson', data: this._harbourGeo() });
    map.addLayer({
      id: 'harbours', type: 'symbol', source: 'harbours', minzoom: 7,
      layout: {
        visibility: this.harboursOn ? 'visible' : 'none',
        'icon-image': ['get', 'icon'], 'icon-size': ['interpolate', ['linear'], ['zoom'], 7, 0.75, 11, 1], 'icon-allow-overlap': true,
        'text-field': ['step', ['zoom'], '', 10, ['get', 'name']], 'text-font': ['Noto Sans Bold'], 'text-size': 11,
        'text-offset': [0, 1.5], 'text-anchor': 'top', 'text-optional': true,
      },
      paint: { 'text-color': dark ? '#ffffff' : '#0b2545', 'text-halo-color': dark ? '#0b2545' : '#ffffff', 'text-halo-width': 1.5 },
    });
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
    // Önce taban harita görünsün; ek veriler ilk 'idle' sonrasında
    const go = () => { if (this.enabled || this.harboursOn) this.schedule(0); };
    // GPS takibinde harita hiç 'idle' olmayabilir: en geç 2,5 sn sonra başla
    if (map._hydronIdle) go();
    else { let done = false; const fire = () => { if (done) return; done = true; map._hydronIdle = true; go(); }; map.once('idle', fire); setTimeout(fire, 2500); }
  }

  setHarbours(on) {
    this.settings.harbours = on;
    if (this.map.getLayer('harbours')) this.map.setLayoutProperty('harbours', 'visibility', on ? 'visible' : 'none');
    if (on) this.schedule(0);
  }

  setEnabled(on) {
    this.settings.fuel = on;
    if (this.map.getLayer('fuel')) this.map.setLayoutProperty('fuel', 'visibility', on ? 'visible' : 'none');
    if (on) this.schedule(0);
  }

  schedule(delay = 600) {
    clearTimeout(this.timer);
    if (!this.enabled && !this.harboursOn) return;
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
    const key = `hydron.poi.${x}.${y}`;
    try {
      const c = JSON.parse(localStorage.getItem(key) || 'null');
      if (c && Date.now() - c.at < TTL) {
        c.items.forEach((s) => this.stations.set(s.id, s));
        (c.harbours || []).forEach((s) => this.harbours.set(s.id, s));
        return;
      }
    } catch {}
    if (this.loading.has(key)) return;
    this.loading.add(key);
    const bb = `(${y * TILE},${x * TILE},${(y + 1) * TILE},${(x + 1) * TILE})`;
    // Hızlı sorgu: marinalar ve tüm akaryakıt noktaları; marinaya yakınlık tarayıcıda hesaplanır
    const q = `[out:json][timeout:30];(nwr["waterway"="fuel"]${bb};nwr["seamark:small_craft_facility:category"~"fuel"]${bb};nwr["amenity"="fuel"]${bb};nwr["leisure"="marina"]${bb};`
      + `nwr["seamark:type"="harbour"]${bb};nwr["harbour"]${bb};nwr["name"~"balıkçı (barına|liman)|balikci (barina|liman)|fishing (harbou?r|port)",i]${bb};);out center tags;`;
    try {
      const j = await overpass(q);
      const marinas = j.elements.filter((e) => e.tags?.leisure === 'marina').map((e) => [e.lon ?? e.center?.lon, e.lat ?? e.center?.lat]);
      const near = (ll) => marinas.some(([x, y]) => Math.hypot((x - ll[0]) * Math.cos((y * Math.PI) / 180), y - ll[1]) * 111320 < 350);
      const isFuel = (tg = {}) => tg.amenity === 'fuel' || tg.waterway === 'fuel' || /fuel/.test(tg['seamark:small_craft_facility:category'] || '');
      const items = j.elements.filter((e) => isFuel(e.tags)).map(parseStation)
        .filter((st) => st && (st.marine || near(st.lngLat)));
      items.forEach((s) => this.stations.set(s.id, s));
      const harbours = dedupe(j.elements.map(parseHarbour).filter(Boolean));
      harbours.forEach((s) => this.harbours.set(s.id, s));
      try { localStorage.setItem(key, JSON.stringify({ at: Date.now(), items, harbours })); } catch {}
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

  _harbourGeo() {
    const features = [];
    for (const s of this.harbours.values()) {
      features.push({ type: 'Feature', properties: { id: s.id, icon: s.kind === 'fishing' ? 'harbour-f' : 'harbour-m', name: s.name || '' }, geometry: { type: 'Point', coordinates: s.lngLat } });
    }
    return { type: 'FeatureCollection', features };
  }

  _refresh() {
    this.map.getSource('fuel')?.setData(this._geo());
    this.map.getSource('harbours')?.setData(this._harbourGeo());
  }

  _harbourPopup(f) {
    const s = this.harbours.get(f.properties.id);
    if (!s) return;
    const kind = s.kind === 'fishing' ? t('Balıkçı barınağı') : t('Marina');
    const el = document.createElement('div');
    el.className = 'fuel-pop';
    const title = document.createElement('div');
    title.className = 'fp-title';
    title.textContent = s.name || kind;
    const sub = document.createElement('div');
    sub.className = 'fp-sub';
    sub.textContent = [kind, s.operator].filter(Boolean).join(' · ');
    el.append(title, sub);
    const rows = [
      [t('Kapasite'), s.capacity && t('{n} tekne', { n: s.capacity })],
      [t('VHF kanal'), s.vhf],
      [t('Maks. su çekimi'), s.maxdraft && `${s.maxdraft} m`],
    ];
    for (const [k, v] of rows) {
      if (!v) continue;
      const r = document.createElement('div');
      r.className = 'fp-row';
      const a = document.createElement('span'); a.textContent = k;
      const b = document.createElement('b'); b.textContent = v;
      r.append(a, b);
      el.append(r);
    }
    if (s.phone) {
      const r = document.createElement('a');
      r.className = 'fp-link';
      r.href = 'tel:' + s.phone.replace(/[^\d+]/g, '');
      r.textContent = s.phone;
      el.append(r);
    }
    if (/^https?:\/\//i.test(s.website || '')) {
      const r = document.createElement('a');
      r.className = 'fp-link';
      r.href = s.website; r.target = '_blank'; r.rel = 'noopener noreferrer';
      r.textContent = s.website.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');
      el.append(r);
    }
    const note = document.createElement('div');
    note.className = 'fp-note';
    note.textContent = t('Kaynak: OpenStreetMap');
    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'fp-go';
    go.textContent = t('Buraya otomatik rota');
    go.onclick = () => { this.pop?.remove(); this.onRouteTo?.(s.lngLat); };
    el.append(note, go);
    this.pop?.remove();
    this.pop = new maplibregl.Popup({ offset: 16, closeButton: false, className: 'glass-popup', maxWidth: '260px' }).setLngLat(s.lngLat).setDOMContent(el).addTo(this.map);
  }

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

/** Marina / balıkçı barınağı kaydı (OSM). Diğer liman türleri atlanır. */
function parseHarbour(e) {
  const tg = e.tags || {};
  const lat = e.lat ?? e.center?.lat, lon = e.lon ?? e.center?.lon;
  if (lat == null) return null;
  if (tg.amenity === 'fuel' || tg.waterway === 'fuel') return null;
  const name = tg.name || tg['seamark:name'] || '';
  const cat = [tg['seamark:harbour:category'], tg['harbour:category'], tg.harbour].filter(Boolean).join(' ').toLowerCase();
  const fishing = /fish/.test(cat) || /bal[ıi]k[çc][ıi]|fishing/i.test(name) || tg.industrial === 'fishing';
  const marina = tg.leisure === 'marina' || /marina|yacht/.test(cat) || /marina/i.test(name);
  if (!fishing && !marina) return null;
  return {
    id: `${e.type[0]}${e.id}`, lngLat: [lon, lat], name, kind: fishing ? 'fishing' : 'marina',
    operator: tg.operator || '',
    capacity: tg.capacity || tg['seamark:harbour:berths'] || '',
    vhf: tg['vhf'] || tg['vhf:channel'] || tg['communication:vhf'] || tg['seamark:radio_station:channel'] || '',
    maxdraft: tg.maxdraft || tg['seamark:harbour:maximum_draught'] || '',
    phone: tg.phone || tg['contact:phone'] || '',
    website: tg.website || tg['contact:website'] || '',
    rank: (name ? 2 : 0) + (e.type === 'node' ? 0 : 1),
  };
}

/** Aynı limanın birden çok kaydını (alan + nokta + seamark) teke indir */
function dedupe(list) {
  list.sort((a, b) => b.rank - a.rank);
  const out = [];
  for (const h of list) {
    const dup = out.some((o) => o.kind === h.kind
      && Math.hypot((o.lngLat[0] - h.lngLat[0]) * Math.cos((h.lngLat[1] * Math.PI) / 180), o.lngLat[1] - h.lngLat[1]) * 111320 < 300);
    if (!dup) out.push(h);
  }
  return out;
}

/** Marina (çapa) veya balıkçı barınağı (balık) simgesi */
function harbourIcon(color, kind) {
  const s = 56;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const g = c.getContext('2d');
  g.fillStyle = color; g.strokeStyle = '#fff'; g.lineWidth = 4;
  g.beginPath(); g.roundRect(4, 4, 48, 48, 14); g.fill(); g.stroke();
  g.strokeStyle = '#fff'; g.fillStyle = '#fff'; g.lineWidth = 3.5; g.lineCap = 'round';
  if (kind === 'anchor') {
    g.beginPath(); g.arc(28, 15, 4, 0, Math.PI * 2); g.stroke();
    g.beginPath(); g.moveTo(28, 19); g.lineTo(28, 42); g.stroke();
    g.beginPath(); g.moveTo(20, 25); g.lineTo(36, 25); g.stroke();
    g.beginPath(); g.arc(28, 30, 12, Math.PI * 0.15, Math.PI * 0.85); g.stroke();
  } else {
    g.beginPath(); g.ellipse(25, 28, 12, 7.5, 0, 0, Math.PI * 2); g.fill();
    g.beginPath(); g.moveTo(35, 28); g.lineTo(45, 20); g.lineTo(45, 36); g.closePath(); g.fill();
    g.fillStyle = color; g.beginPath(); g.arc(19, 26, 1.8, 0, Math.PI * 2); g.fill();
  }
  return g.getImageData(0, 0, s, s);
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
