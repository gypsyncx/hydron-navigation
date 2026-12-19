import * as maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import './style.css';
import { GpsSource } from './gps.js';
import { circle, distanceNm, NM_TO_KM } from './geo.js';

maplibregl.setWorkerUrl(workerUrl);

/* ---------- Ayarlar (cihazda saklanır) ---------- */
const DEFAULTS = {
  base: 'light',          // light | detailed | night
  seamarks: true,
  theme: 'auto',          // auto | light | dark
  coordFormat: 'dm',      // dm (derece-dakika) | dd (ondalık)
  distUnit: 'nm',         // nm | km
  track: true,            // iz kaydı
  sim: false,             // simülasyon modu
  view: { center: [28.98, 40.85], zoom: 8.5, bearing: 0 },
};
const settings = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('hydron.settings') || '{}') };
const save = () => localStorage.setItem('hydron.settings', JSON.stringify(settings));

/* ---------- Harita stilleri ---------- */
const BASES = {
  light: { label: 'Açık', url: 'https://tiles.openfreemap.org/styles/positron', dark: false },
  detailed: { label: 'Detaylı', url: 'https://tiles.openfreemap.org/styles/liberty', dark: false },
  night: { label: 'Gece', url: 'https://tiles.openfreemap.org/styles/dark', dark: true },
};

const prefersDark = window.matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const dark = settings.theme === 'dark' || (settings.theme === 'auto' && (BASES[settings.base].dark || prefersDark.matches));
  document.documentElement.classList.toggle('dark', dark);
  document.querySelector('meta[name="theme-color"]').content = dark ? '#000000' : '#0b2545';
}
prefersDark.addEventListener('change', applyTheme);

/* ---------- Harita ---------- */
const map = new maplibregl.Map({
  container: 'map',
  style: BASES[settings.base].url,
  center: settings.view.center,
  zoom: settings.view.zoom,
  bearing: settings.view.bearing,
  attributionControl: { compact: true },
  maxPitch: 0,
  dragRotate: true,
  touchPitch: false,
});
const scaleCtrl = new maplibregl.ScaleControl({ unit: settings.distUnit === 'nm' ? 'nautical' : 'metric', maxWidth: 110 });
map.addControl(scaleCtrl, 'bottom-left');

// OpenSeaMap deniz işaretleri (fener, şamandıra, liman vb.) katmanı
function addSeamarks() {
  if (map.getSource('seamarks')) return;
  map.addSource('seamarks', {
    type: 'raster',
    tiles: ['https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png'],
    tileSize: 256,
    maxzoom: 18,
    attribution: '© <a href="https://www.openseamap.org" target="_blank">OpenSeaMap</a>',
  });
  map.addLayer({
    id: 'seamarks',
    type: 'raster',
    source: 'seamarks',
    paint: { 'raster-opacity': 1, 'raster-fade-duration': 200 },
    layout: { visibility: settings.seamarks ? 'visible' : 'none' },
  });
}
const EMPTY = { type: 'FeatureCollection', features: [] };
function addNavLayers() {
  if (map.getSource('accuracy')) return;
  map.addSource('accuracy', { type: 'geojson', data: fix ? circle(fix.lngLat, fix.accuracy) : EMPTY });
  map.addLayer({ id: 'accuracy', type: 'fill', source: 'accuracy', paint: { 'fill-color': '#0fa3b1', 'fill-opacity': 0.14 } });
  map.addLayer({ id: 'accuracy-line', type: 'line', source: 'accuracy', paint: { 'line-color': '#0fa3b1', 'line-width': 1, 'line-opacity': 0.5 } });
  map.addSource('track', { type: 'geojson', data: trackGeoJSON() });
  map.addLayer({
    id: 'track', type: 'line', source: 'track',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': BASES[settings.base].dark ? '#3ccfd8' : '#0b2545', 'line-width': 3, 'line-opacity': 0.8, 'line-dasharray': [1, 1.6] },
  });
}
map.on('style.load', () => {
  addSeamarks();
  addNavLayers();
  // Denizi biraz daha "deniz mavisi" yap (açık stillerde)
  if (map.getLayer('water')) {
    map.setPaintProperty('water', 'fill-color', BASES[settings.base].dark ? '#0d2f52' : '#a9d3f5');
  }
});

const statusText = document.getElementById('statusText');
map.on('load', () => {
  statusText.textContent = 'Harita hazır';
  // Atıf kutusunu küçük (ⓘ) başlat
  document.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show');
});
map.on('error', (e) => {
  if (!navigator.onLine) statusText.textContent = 'Çevrimdışı · önbellekten gösteriliyor';
  console.warn(e?.error?.message || e);
});

/* ---------- Koordinat gösterimi ---------- */
const latText = document.getElementById('latText');
const lonText = document.getElementById('lonText');
function fmt(v, pos, neg) {
  const h = v >= 0 ? pos : neg;
  const a = Math.abs(v);
  if (settings.coordFormat === 'dd') return `${a.toFixed(5)}° ${h}`;
  const d = Math.floor(a);
  const m = (a - d) * 60;
  return `${d}°${m.toFixed(3).padStart(6, '0')}' ${h}`;
}
function showCoords(lngLat) {
  latText.textContent = fmt(lngLat.lat, 'N', 'S');
  lonText.textContent = fmt(lngLat.lng, 'E', 'W');
}
const coordSource = () => (fix ? { lng: fix.lngLat[0], lat: fix.lngLat[1] } : map.getCenter());
map.on('move', () => { if (!fix) showCoords(map.getCenter()); });
map.on('mousemove', (e) => { if (!fix) showCoords(e.lngLat); });
map.on('mouseout', () => showCoords(coordSource()));
map.on('moveend', () => {
  const c = map.getCenter();
  settings.view = { center: [c.lng, c.lat], zoom: map.getZoom(), bearing: map.getBearing() };
  save();
});
showCoords(map.getCenter());

/* ---------- Sağ butonlar ---------- */
document.getElementById('zoomIn').onclick = () => map.zoomIn({ duration: 300 });
document.getElementById('zoomOut').onclick = () => map.zoomOut({ duration: 300 });
const compassIcon = document.getElementById('compassIcon');
map.on('rotate', () => { compassIcon.style.transform = `rotate(${-map.getBearing()}deg)`; });
compassIcon.style.transform = `rotate(${-map.getBearing()}deg)`;
document.getElementById('compassBtn').onclick = () => map.easeTo({ bearing: 0, duration: 500 });

/* ---------- Alt sayfa (sheet) ---------- */
const sheet = document.getElementById('sheet');
const sheetContent = document.getElementById('sheetContent');
const backdrop = document.getElementById('backdrop');
let currentSheet = null;

function openSheet(name) {
  currentSheet = name;
  sheetContent.innerHTML = '';
  SHEETS[name](sheetContent);
  sheet.style.transform = '';
  sheet.classList.add('open');
  sheet.setAttribute('aria-hidden', 'false');
  backdrop.classList.add('show');
}
function closeSheet() {
  currentSheet = null;
  sheet.style.transform = '';
  sheet.classList.remove('open');
  sheet.setAttribute('aria-hidden', 'true');
  backdrop.classList.remove('show');
  setTab('map');
}
backdrop.onclick = closeSheet;
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && currentSheet) closeSheet(); });

// Aşağı sürükleyerek kapatma
let dragY = null;
sheet.addEventListener('pointerdown', (e) => {
  if (sheetContent.scrollTop > 0 && e.target.closest('.sheet-content')) return;
  if (e.target.closest('button, input, label')) return;
  dragY = e.clientY;
  sheet.style.transition = 'none';
  sheet.setPointerCapture(e.pointerId);
});
sheet.addEventListener('pointermove', (e) => {
  if (dragY === null) return;
  const dy = Math.max(0, e.clientY - dragY);
  sheet.style.transform = `translateY(${dy}px)`;
});
sheet.addEventListener('pointerup', (e) => {
  if (dragY === null) return;
  const dy = e.clientY - dragY;
  dragY = null;
  sheet.style.transition = '';
  if (dy > 90) closeSheet(); else sheet.style.transform = '';
});

/* ---------- Yardımcı arayüz parçaları ---------- */
const h = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };

function segmented(options, value, onChange) {
  const el = h('<div class="segmented"><div class="thumb"></div></div>');
  const thumb = el.firstElementChild;
  const btns = options.map(([v, label]) => {
    const b = h(`<button type="button">${label}</button>`);
    b.onclick = () => { place(v); onChange(v); };
    el.appendChild(b);
    return [v, b];
  });
  function place(v) {
    const i = btns.findIndex(([k]) => k === v);
    const w = 100 / btns.length;
    thumb.style.width = `calc(${w}% - 4px)`;
    thumb.style.left = '2px';
    thumb.style.transform = `translateX(calc(${i * 100}% + ${i * 4}px))`;
  }
  place(value);
  return el;
}

function switchRow(icon, color, label, checked, onChange) {
  const row = h(`<label class="row">
      <span class="row-icon" style="background:${color}">${icon}</span>
      <span class="grow">${label}</span>
      <span class="switch"><input type="checkbox" ${checked ? 'checked' : ''}><span></span></span>
    </label>`);
  row.querySelector('input').onchange = (e) => onChange(e.target.checked);
  return row;
}

const ICONS = {
  buoy: '<svg viewBox="0 0 24 24"><path d="M12 3v4M8 21h8M9 7h6l2 10H7z"/></svg>',
  depth: '<svg viewBox="0 0 24 24"><path d="M12 3v14M7 12l5 5 5-5M4 21h16"/></svg>',
  temp: '<svg viewBox="0 0 24 24"><path d="M14 14.8V4a2 2 0 10-4 0v10.8a4 4 0 104 0z"/></svg>',
  wave: '<svg viewBox="0 0 24 24"><path d="M2 12c2-3 4-3 6 0s4 3 6 0 4-3 6 0"/><path d="M2 18c2-3 4-3 6 0s4 3 6 0 4-3 6 0"/></svg>',
  current: '<svg viewBox="0 0 24 24"><path d="M4 8h12l-3-3M20 16H8l3 3"/></svg>',
  wind: '<svg viewBox="0 0 24 24"><path d="M3 8h11a3 3 0 10-3-3M3 16h15a3 3 0 11-3 3M3 12h8"/></svg>',
  track: '<svg viewBox="0 0 24 24"><path d="M4 20c4-1 3-6 7-7s4-6 9-9" stroke-dasharray="2 3"/></svg>',
  sim: '<svg viewBox="0 0 24 24"><path d="M3 17l2-6h14l2 6z"/><path d="M12 11V4l5 5"/><path d="M2 21c2-1.5 4-1.5 6 0s4 1.5 6 0 4-1.5 6 0"/></svg>',
  route: '<svg viewBox="0 0 24 24"><circle cx="6" cy="18" r="2"/><circle cx="18" cy="6" r="2"/><path d="M8 18h5a3 3 0 000-6h-2a3 3 0 010-6h5"/></svg>',
};

function soonRow(icon, color, label, note) {
  return h(`<div class="row">
      <span class="row-icon" style="background:${color}">${icon}</span>
      <span class="grow">${label}<div class="muted">${note}</div></span>
      <span class="badge-soon">Yakında</span>
    </div>`);
}

/* ---------- Sayfa içerikleri ---------- */
const SHEETS = {
  layers(root) {
    root.append(
      h('<h2>Katmanlar</h2>'),
      h('<div class="list-title">Altlık harita</div>'),
      segmented(Object.entries(BASES).map(([k, b]) => [k, b.label]), settings.base, (v) => {
        settings.base = v; save(); applyTheme();
        map.setStyle(BASES[v].url);
      }),
    );
    const list = h('<div class="list"></div>');
    list.append(
      switchRow(ICONS.buoy, '#ff9500', 'Deniz işaretleri', settings.seamarks, (on) => {
        settings.seamarks = on; save();
        if (map.getLayer('seamarks')) map.setLayoutProperty('seamarks', 'visibility', on ? 'visible' : 'none');
      }),
    );
    root.append(h('<div class="list-title">Seyir katmanları</div>'), list);
    const soon = h('<div class="list"></div>');
    soon.append(
      soonRow(ICONS.depth, '#0a84ff', 'Derinlik', 'Batimetri ve derinlik eğrileri'),
      soonRow(ICONS.wave, '#5ac8fa', 'Dalga', 'Yükseklik, yön, periyot'),
    );
    root.append(soon);
  },

  route(root) {
    root.append(
      h('<h2>Rota</h2>'),
      h('<p class="lead">Haritaya dokunarak waypoint ekleyip rotanı çizeceksin. Her bacağın mesafesi, kerterizi, toplam mesafe ve tahmini varış süresi burada görünecek.</p>'),
    );
    const l = h('<div class="list"></div>');
    l.append(soonRow(ICONS.route, '#34c759', 'Rota oluştur', 'Adım 3’te etkinleşecek'));
    root.append(l);
  },

  data(root) {
    root.append(
      h('<h2>Deniz verileri</h2>'),
      h('<p class="lead">Bulunduğun bölge ve rota üzerindeki deniz koşulları.</p>'),
    );
    const l = h('<div class="list"></div>');
    l.append(
      soonRow(ICONS.depth, '#0a84ff', 'Derinlik', 'GEBCO / EMODnet batimetri'),
      soonRow(ICONS.temp, '#ff3b30', 'Deniz suyu sıcaklığı', 'Saatlik tahmin'),
      soonRow(ICONS.wave, '#5ac8fa', 'Dalga', 'Yükseklik, yön, periyot'),
      soonRow(ICONS.current, '#5856d6', 'Akıntı', 'Hız ve yön'),
      soonRow(ICONS.wind, '#8e8e93', 'Rüzgâr', 'Hız, hamle ve yön'),
    );
    root.append(l);
  },

  settings(root) {
    root.append(h('<h2>Ayarlar</h2>'));
    root.append(h('<div class="list-title">Görünüm</div>'));
    root.append(segmented([['auto', 'Otomatik'], ['light', 'Açık'], ['dark', 'Koyu']], settings.theme, (v) => {
      settings.theme = v; save(); applyTheme();
    }));
    root.append(h('<div class="list-title">Koordinat biçimi</div>'));
    root.append(segmented([['dm', '40°51.000\''], ['dd', '40.85000°']], settings.coordFormat, (v) => {
      settings.coordFormat = v; save(); showCoords(coordSource());
    }));
    root.append(h('<div class="list-title">Mesafe birimi</div>'));
    root.append(segmented([['nm', 'Deniz mili'], ['km', 'Kilometre']], settings.distUnit, (v) => {
      settings.distUnit = v; save();
      scaleCtrl.setUnit(v === 'nm' ? 'nautical' : 'metric');
      updateInstruments();
    }));
    root.append(h('<div class="list-title">GPS</div>'));
    const g = h('<div class="list"></div>');
    g.append(
      switchRow(ICONS.track, '#0b2545', 'İz kaydı', settings.track, (on) => { settings.track = on; save(); }),
      switchRow(ICONS.sim, '#af52de', 'Simülasyon modu<div class="muted">Masada denemek için sanal tekne</div>', settings.sim, (on) => {
        settings.sim = on; save();
        if (gps.active) startGps();
      }),
    );
    const clear = h('<div class="row"><button class="row-btn danger" type="button">İzi temizle</button></div>');
    clear.querySelector('button').onclick = () => { trackCoords = []; trackLenNm = 0; saveTrack(); refreshTrack(); updateInstruments(); toast('İz temizlendi'); };
    const stop = h('<div class="row"><button class="row-btn" type="button">GPS’i durdur</button></div>');
    stop.querySelector('button').onclick = () => { stopGps(); closeSheet(); };
    g.append(clear, stop);
    root.append(g);
    root.append(h(`<p class="lead" style="font-size:12px">Hydron Navigation prototip · Resmi seyir haritalarının (ENC) yerine geçmez.</p>`));
  },
};

/* ---------- Sekmeler ---------- */
const tabs = [...document.querySelectorAll('.tab')];
function setTab(name) { tabs.forEach((t) => t.classList.toggle('active', t.dataset.tab === name)); }
tabs.forEach((t) => {
  t.onclick = () => {
    const name = t.dataset.tab;
    if (name === 'map' || currentSheet === name) return closeSheet();
    setTab(name);
    openSheet(name);
  };
});
document.getElementById('layersBtn').onclick = () => (currentSheet === 'layers' ? closeSheet() : (setTab(''), openSheet('layers')));

/* ---------- GPS, tekne işareti, iz ---------- */
let fix = null;
let follow = false;
let trackCoords = JSON.parse(localStorage.getItem('hydron.track') || '[]');
let trackLenNm = trackCoords.reduce((sum, c, i) => (i ? sum + distanceNm(trackCoords[i - 1], c) : 0), 0);
let trackSaveT = 0;
let wakeLock = null;

const $ = (id) => document.getElementById(id);
const locateBtn = $('locateBtn');
const instruments = $('instruments');

function trackGeoJSON() {
  return { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: trackCoords.length > 1 ? trackCoords : [] } };
}
function refreshTrack() { map.getSource('track')?.setData(trackGeoJSON()); }
function saveTrack() { localStorage.setItem('hydron.track', JSON.stringify(trackCoords.slice(-20000))); }

let toastT;
function toast(msg, ms = 2600) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastT);
  toastT = setTimeout(() => t.classList.remove('show'), ms);
}

const boatEl = h(`<div class="boat"><svg viewBox="0 0 44 44">
  <circle class="dot" cx="22" cy="22" r="8"/>
  <path class="arrow" d="M22 4l8 22-8-5-8 5z" style="display:none"/>
</svg></div>`);
const boatArrow = boatEl.querySelector('.arrow');
const boatDot = boatEl.querySelector('.dot');
const boat = new maplibregl.Marker({ element: boatEl, rotationAlignment: 'map', pitchAlignment: 'map' });

function fmtDist(nm) {
  return settings.distUnit === 'km' ? (nm * NM_TO_KM).toFixed(2) : nm.toFixed(2);
}
function updateInstruments() {
  $('trackVal').textContent = fmtDist(trackLenNm);
  $('trackUnit').textContent = settings.distUnit === 'km' ? 'km' : 'nm';
  if (!fix) return;
  $('sogVal').textContent = fix.sog.toFixed(1);
  $('cogVal').textContent = fix.cog === null ? '---' : String(Math.round(fix.cog) % 360).padStart(3, '0');
  $('accVal').textContent = Math.round(fix.accuracy);
}

function onFix(f) {
  const first = !fix;
  fix = f;
  locateBtn.classList.remove('waiting');
  statusText.textContent = settings.sim ? 'Simülasyon · sanal tekne' : `GPS aktif · ±${Math.round(f.accuracy)} m`;

  boat.setLngLat(f.lngLat);
  if (first) boat.addTo(map);
  const moving = f.cog !== null;
  boatArrow.style.display = moving ? '' : 'none';
  boatDot.style.display = moving ? 'none' : '';
  boat.setRotation(moving ? f.cog : 0);

  map.getSource('accuracy')?.setData(circle(f.lngLat, f.accuracy));

  // İz: 10 m'den fazla hareket ve makul doğruluk varsa nokta ekle
  if (settings.track && f.accuracy < 60) {
    const last = trackCoords[trackCoords.length - 1];
    const d = last ? distanceNm(last, f.lngLat) : Infinity;
    if (!last || d * 1852 > 10) {
      if (last && d < 5) trackLenNm += d; // 5 nm üstü sıçrama = yeni oturum, mesafeye ekleme
      trackCoords.push([+f.lngLat[0].toFixed(6), +f.lngLat[1].toFixed(6)]);
      refreshTrack();
      if (Date.now() - trackSaveT > 10000) { saveTrack(); trackSaveT = Date.now(); }
    }
  }

  showCoords({ lng: f.lngLat[0], lat: f.lngLat[1] });
  updateInstruments();
  if (follow) map.easeTo({ center: f.lngLat, zoom: first ? Math.max(map.getZoom(), 13) : map.getZoom(), duration: first ? 1200 : 900, easing: (t) => t });
}

const gps = new GpsSource(onFix, (msg, code) => {
  toast(msg, 4000);
  if (code === 1) stopGps();
});

async function startGps() {
  setFollow(true);
  locateBtn.classList.add('waiting');
  instruments.hidden = false;
  statusText.textContent = 'Konum aranıyor…';
  if (settings.sim) gps.startSim(fix?.lngLat || [map.getCenter().lng, map.getCenter().lat]);
  else gps.start();
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
}
function stopGps() {
  gps.stop();
  saveTrack();
  fix = null;
  boat.remove();
  map.getSource('accuracy')?.setData(EMPTY);
  setFollow(false);
  locateBtn.classList.remove('waiting');
  instruments.hidden = true;
  statusText.textContent = 'GPS kapalı';
  wakeLock?.release?.(); wakeLock = null;
  showCoords(map.getCenter());
}
function setFollow(on) {
  follow = on;
  locateBtn.classList.toggle('follow', on);
}
locateBtn.onclick = () => {
  if (!gps.active) return startGps();
  setFollow(true);
  if (fix) map.easeTo({ center: fix.lngLat, duration: 600 });
};
// Kullanıcı haritayı elle kaydırınca takip modundan çık
map.on('dragstart', (e) => { if (e.originalEvent) setFollow(false); });
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible' && gps.active && !wakeLock) {
    try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
  }
  if (document.visibilityState === 'hidden') { saveTrack(); wakeLock = null; }
});
window.addEventListener('pagehide', saveTrack);
updateInstruments();

applyTheme();

/* ---------- Çevrimdışı destek ---------- */
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`));
}
