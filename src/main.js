import * as maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import './style.css';
import { t, LANG, LOCALE } from './i18n.js';
import { GpsSource } from './gps.js';
import { circle, distanceNm, NM_TO_KM } from './geo.js';
import { RoutePlanner } from './route.js';
import { distanceNm as dNm } from './geo.js';
import { DepthLayer } from './depth.js';
import * as AR from './autoroute.js';
import { FlowLayer } from './wxlayer.js';
import { FuelLayer } from './fuel.js';
import { AisLayer } from './ais.js';
import { Account, renderAccountSheet, mountAuthGate } from './account.js';
import { fetchConditions, hourIndex, compass, level, LEVEL_COLORS } from './weather.js';

maplibregl.setWorkerUrl(workerUrl);

// Sabit HTML metinlerini seçili dile çevir
document.documentElement.lang = LANG;
document.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });

/* ---------- Ayarlar (cihazda saklanır) ---------- */
const DEFAULTS = {
  base: 'light',          // light | detailed | night
  seamarks: true,
  theme: 'auto',          // auto | light | dark
  coordFormat: 'dm',      // dm (derece-dakika) | dd (ondalık)
  distUnit: 'nm',         // nm | km
  track: true,            // iz kaydı
  sim: false,             // simülasyon modu
  planSpeed: 6,           // ETA için planlanan hız (kn)
  depth: true,            // derinlik görünümü
  wxMode: 'off',          // haritada rüzgâr/dalga/akıntı okları
  fuel: true,             // marina yakıt istasyonları
  harbours: true,         // marinalar ve balıkçı barınakları
  ais: 'off',             // AIS gemileri: off | signalk (teknedeki alıcı)
  aisUrl: '',             // Signal K adresi, ör. wss://192.168.1.10:3443
  draft: 2.0,             // tekne su çekimi (m)
  safety: 1.0,            // salma altı güvenlik payı (m)
  view: { center: [28.98, 40.85], zoom: 8.5, bearing: 0 },
};
const settings = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('hydron.settings') || '{}') };
const save = () => localStorage.setItem('hydron.settings', JSON.stringify(settings));

/* ---------- Harita stilleri ---------- */
const BASES = {
  light: { label: t('Açık'), url: 'https://tiles.openfreemap.org/styles/positron', dark: false },
  detailed: { label: t('Detaylı'), url: 'https://tiles.openfreemap.org/styles/liberty', dark: false },
  night: { label: t('Gece'), url: 'https://tiles.openfreemap.org/styles/dark', dark: true },
};

const prefersDark = window.matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const dark = settings.theme === 'dark' || (settings.theme === 'auto' && (BASES[settings.base].dark || prefersDark.matches));
  document.documentElement.classList.toggle('dark', dark);
  document.querySelector('meta[name="theme-color"]').content = dark ? '#000000' : '#0b2545';
}
prefersDark.addEventListener('change', applyTheme);

/* ---------- Harita ---------- */
const map = (window.__map = new maplibregl.Map({
  container: 'map',
  style: BASES[settings.base].url,
  center: settings.view.center,
  zoom: settings.view.zoom,
  bearing: settings.view.bearing,
  attributionControl: { compact: true },
  maxPitch: 0,
  dragRotate: true,
  touchPitch: false,
}));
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
    // İz: rotayla karışmasın diye ince, mor, noktalı
    paint: { 'line-color': '#af52de', 'line-width': 2.5, 'line-opacity': 0.75, 'line-dasharray': [0.1, 1.8] },
  });
}
map.on('style.load', () => {
  depthLayer?.addLayers(BASES[settings.base].dark);
  addSeamarks();
  flowLayer?.addLayers(BASES[settings.base].dark);
  fuelLayer?.addLayers(BASES[settings.base].dark);
  aisLayer?.addLayers(BASES[settings.base].dark);
  account?.addLayers(BASES[settings.base].dark);
  planner?.addLayers(BASES[settings.base].dark);
  addNavLayers();
  // Denizi biraz daha "deniz mavisi" yap (açık stillerde)
  if (map.getLayer('water')) {
    map.setPaintProperty('water', 'fill-color', BASES[settings.base].dark ? '#0d2f52' : '#a9d3f5');
  }
});

const statusText = document.getElementById('statusText');
map.on('load', () => {
  statusText.textContent = t('Harita hazır');
  // Atıf kutusunu küçük (ⓘ) başlat
  document.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show');
});
map.on('error', (e) => {
  if (!navigator.onLine) statusText.textContent = t('Çevrimdışı · önbellekten gösteriliyor');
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
  ship: '<svg viewBox="0 0 24 24"><path d="M12 3l5 15-5-3-5 3z"/></svg>',
  harbour: '<svg viewBox="0 0 24 24"><circle cx="12" cy="5" r="2"/><path d="M12 7v14M7 11h10M4 14a8 8 0 0016 0"/></svg>',
  fuel: '<svg viewBox="0 0 24 24"><path d="M4 21V5a2 2 0 012-2h6a2 2 0 012 2v16M3 21h12M6 8h6M14 10h2a2 2 0 012 2v4a1.5 1.5 0 003 0V9l-3-3"/></svg>',
  route: '<svg viewBox="0 0 24 24"><circle cx="6" cy="18" r="2"/><circle cx="18" cy="6" r="2"/><path d="M8 18h5a3 3 0 000-6h-2a3 3 0 010-6h5"/></svg>',
};

function soonRow(icon, color, label, note) {
  return h(`<div class="row">
      <span class="row-icon" style="background:${color}">${icon}</span>
      <span class="grow">${label}<div class="muted">${note}</div></span>
      <span class="badge-soon">${t('Yakında')}</span>
    </div>`);
}

/* ---------- Sayfa içerikleri ---------- */
const SHEETS = {
  layers(root) {
    root.append(
      h(`<h2>${t('Katmanlar')}</h2>`),
      h(`<div class="list-title">${t('Altlık harita')}</div>`),
      segmented(Object.entries(BASES).map(([k, b]) => [k, b.label]), settings.base, (v) => {
        settings.base = v; save(); applyTheme();
        map.setStyle(BASES[v].url);
      }),
    );
    const list = h('<div class="list"></div>');
    list.append(
      switchRow(ICONS.buoy, '#ff9500', t('Deniz işaretleri'), settings.seamarks, (on) => {
        settings.seamarks = on; save();
        if (map.getLayer('seamarks')) map.setLayoutProperty('seamarks', 'visibility', on ? 'visible' : 'none');
      }),
    );
    root.append(h(`<div class="list-title">${t('Seyir katmanları')}</div>`), list);
    list.append(switchRow(ICONS.depth, '#0b2545', `${t('Derinlik')}<div class="muted">${t('Renkli derinlik alanları ve eğriler')}</div>`, settings.depth, (on) => {
      depthLayer.setEnabled(on); save();
    }));
    list.append(switchRow(ICONS.harbour, '#0fa3b1', `${t('Marinalar ve barınaklar')}<div class="muted">${t('Marina ve balıkçı barınakları')}</div>`, settings.harbours, (on) => {
      fuelLayer.setHarbours(on); save();
    }));
    list.append(switchRow(ICONS.fuel, '#34c759', `${t('Yakıt istasyonları')}<div class="muted">${t('Marina yakıtı · D dizel, {p} benzin', { p: LANG === 'tr' ? 'B' : 'P' })}</div>`, settings.fuel, (on) => {
      fuelLayer.setEnabled(on); save();
    }));
    list.append(switchRow(ICONS.ship, '#0a84ff', `${t('AIS gemileri')}<div class="muted">${t('Teknedeki AIS alıcısından (Signal K)')}</div>`, settings.ais === 'signalk', (on) => {
      if (on && !settings.aisUrl) { toast(t('Önce Signal K adresini gir')); settings.ais = 'signalk'; save(); openSheet('layers'); return; }
      aisLayer.setMode(on ? 'signalk' : 'off'); save(); openSheet('layers');
    }));
    if (settings.ais === 'signalk') {
      const row = h(`<div class="acc-field"><span>${t('Signal K adresi')}</span><input type="text" inputmode="url" autocomplete="off" spellcheck="false" placeholder="wss://192.168.1.10:3443"></div>`);
      const inp = row.querySelector('input');
      inp.value = settings.aisUrl || '';
      inp.onchange = () => { settings.aisUrl = inp.value.trim(); save(); aisLayer.setMode(settings.aisUrl ? 'signalk' : 'off'); if (!settings.aisUrl) settings.ais = 'signalk'; };
      const st = h(`<div class="muted ais-status"></div>`);
      const label = { connecting: t('Bağlanıyor…'), open: t('Bağlı · {n} gemi', { n: aisLayer.targets.size }), error: t('Bağlanamadı'), closed: t('Bağlantı koptu, yeniden deneniyor') };
      st.textContent = settings.aisUrl ? (label[aisLayer.status] || '') : t('Adres girilmedi');
      row.append(st);
      list.append(row);
      list.append(h(`<div class="acc-field muted" style="font-weight:500">${t('Teknedeki AIS alıcısı bir Signal K sunucusuna (ör. Raspberry Pi) bağlı olmalı. Uygulama güvenli bağlantı (wss://) ister; Signal K’da SSL’i aç.')}</div>`));
    }
    root.append(depthLegend());
    const soon = h('<div class="list"></div>');
    soon.append(soonRow(ICONS.wave, '#5ac8fa', t('Dalga'), t('Yükseklik, yön, periyot')));
    root.append(soon);
  },

  route(root) { renderRouteSheet(root); },

  data(root) { renderDataSheet(root); },

  account(root) {
    renderAccountSheet(root, account, { h, toast, switchRow, rerender: () => openSheet('account') });
  },

  settings(root) {
    root.append(h(`<h2>${t('Ayarlar')}</h2>`));
    const accList = h('<div class="list"></div>');
    const accRow = h(`<button type="button" class="row acc-row"><span class="row-icon" style="background:#0b2545"><svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"/><path d="M4 21c1-4 4-6 8-6s7 2 8 6"/></svg></span><span class="grow"><span class="acc-title"></span><div class="muted"></div></span><span class="chev">›</span></button>`);
    accRow.querySelector('.acc-title').textContent = account.user ? (account.profile?.full_name || account.user.email) : t('Hesap');
    accRow.querySelector('.muted').textContent = account.user ? (account.profile?.boat_name || '') : t('Kayıt ol veya giriş yap · konum paylaşımı');
    accRow.onclick = () => openSheet('account');
    accList.append(accRow);
    if (account.user) {
      const outRow = h(`<div class="row"><button class="row-btn danger" type="button">${t('Çıkış yap')}</button></div>`);
      outRow.querySelector('button').onclick = async () => { await account.signOut(); closeSheet(); toast(t('Çıkış yapıldı')); };
      accList.append(outRow);
    }
    root.append(accList);
    root.append(h(`<div class="list-title">${t('Dil')}</div>`));
    root.append(segmented([['en', 'English'], ['tr', 'Türkçe']], LANG, (v) => { settings.lang = v; save(); setTimeout(() => location.reload(), 250); }));
    root.append(h(`<div class="list-title">${t('Görünüm')}</div>`));
    root.append(segmented([['auto', t('Otomatik')], ['light', t('Açık')], ['dark', t('Koyu')]], settings.theme, (v) => {
      settings.theme = v; save(); applyTheme();
    }));
    root.append(h(`<div class="list-title">${t('Koordinat biçimi')}</div>`));
    root.append(segmented([['dm', '40°51.000\''], ['dd', '40.85000°']], settings.coordFormat, (v) => {
      settings.coordFormat = v; save(); showCoords(coordSource());
    }));
    root.append(h(`<div class="list-title">${t('Mesafe birimi')}</div>`));
    root.append(segmented([['nm', t('Deniz mili')], ['km', t('Kilometre')]], settings.distUnit, (v) => {
      settings.distUnit = v; save();
      scaleCtrl.setUnit(v === 'nm' ? 'nautical' : 'metric');
      updateInstruments();
      planner._renderLabels();
      renderRouteBar();
    }));
    root.append(h('<div class="list-title">GPS</div>'));
    const g = h('<div class="list"></div>');
    g.append(
      switchRow(ICONS.track, '#af52de', `${t('İz kaydı')}<div class="muted">${t('Geçtiğin yol, haritada mor noktalı çizgi')}</div>`, settings.track, (on) => { settings.track = on; save(); }),
      switchRow(ICONS.sim, '#af52de', `${t('Simülasyon modu')}<div class="muted">${t('Masada denemek için sanal tekne')}</div>`, settings.sim, (on) => {
        settings.sim = on; save();
        if (gps.active) startGps();
      }),
    );
    const clear = h(`<div class="row"><button class="row-btn danger" type="button">${t('İzi temizle')}</button></div>`);
    clear.querySelector('button').onclick = () => { trackSegs = []; trackCoords = null; if (gps.active) newTrackSegment(); trackLenNm = 0; saveTrack(); refreshTrack(); updateInstruments(); toast(t('İz temizlendi')); };
    const stop = h(`<div class="row"><button class="row-btn" type="button">${t('GPS’i durdur')}</button></div>`);
    stop.querySelector('button').onclick = () => { stopGps(); closeSheet(); };
    g.append(clear, stop);
    root.append(g);
    root.append(h(`<p class="lead" style="font-size:12px">${t('Hydron Navigation prototip · Resmi seyir haritalarının (ENC) yerine geçmez.')}</p>`));
  },
};

/* ---------- Sekmeler ---------- */
const tabs = [...document.querySelectorAll('.tab')];
function setTab(name) { tabs.forEach((tb) => tb.classList.toggle('active', tb.dataset.tab === name)); }
tabs.forEach((tb) => {
  tb.onclick = () => {
    const name = tb.dataset.tab;
    if (name === 'map' || currentSheet === name) return closeSheet();
    setTab(name);
    openSheet(name);
  };
});
document.getElementById('layersBtn').onclick = () => (currentSheet === 'layers' ? closeSheet() : (setTab(''), openSheet('layers')));

/* ---------- GPS, tekne işareti, iz ---------- */
let fix = null;
let follow = false;
// İz: her GPS oturumu ayrı bir parça. Simülasyon izi yalnızca bellekte tutulur, kaydedilmez.
localStorage.removeItem('hydron.track'); // eski biçim (simülasyon izleri de içeriyordu)
let trackSegs = JSON.parse(localStorage.getItem('hydron.track2') || '[]');
let trackCoords = null; // aktif parça
const segLen = (seg) => seg.reduce((sum, c, i) => (i ? sum + distanceNm(seg[i - 1], c) : 0), 0);
let trackLenNm = trackSegs.reduce((s2, seg) => s2 + segLen(seg), 0);
let trackSaveT = 0;
let wakeLock = null;

const $ = (id) => document.getElementById(id);
const locateBtn = $('locateBtn');
const instruments = $('instruments');

function trackGeoJSON() {
  return { type: 'Feature', properties: {}, geometry: { type: 'MultiLineString', coordinates: trackSegs.filter((x) => x.length > 1) } };
}
function refreshTrack() { map.getSource('track')?.setData(trackGeoJSON()); }
function saveTrack() {
  // Simülasyon parçaları kaydedilmez
  const real = trackSegs.filter((x) => !x.sim);
  localStorage.setItem('hydron.track2', JSON.stringify(real.slice(-50).map((x) => x.slice(-20000))));
}
function newTrackSegment() {
  trackCoords = [];
  if (settings.sim) trackCoords.sim = true;
  trackSegs.push(trackCoords);
}
function dropSimTrack() {
  const before = trackSegs.length;
  trackSegs = trackSegs.filter((x) => !x.sim);
  if (trackSegs.length !== before) { trackLenNm = trackSegs.reduce((s2, seg) => s2 + segLen(seg), 0); refreshTrack(); updateInstruments(); }
}

let toastT;
function toast(msg, ms = 2600) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastT);
  toastT = setTimeout(() => el.classList.remove('show'), ms);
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
  account?.publish();
  locateBtn.classList.remove('waiting');
  statusText.textContent = settings.sim ? t('Simülasyon · sanal tekne') : t('GPS aktif · ±{a} m', { a: Math.round(f.accuracy) });

  boat.setLngLat(f.lngLat);
  if (first) boat.addTo(map);
  const moving = f.cog !== null;
  boatArrow.style.display = moving ? '' : 'none';
  boatDot.style.display = moving ? 'none' : '';
  boat.setRotation(moving ? f.cog : 0);

  map.getSource('accuracy')?.setData(circle(f.lngLat, f.accuracy));

  // İz: 10 m'den fazla hareket ve makul doğruluk varsa nokta ekle
  if (settings.track && f.accuracy < 60) {
    if (!trackCoords) newTrackSegment();
    const last = trackCoords[trackCoords.length - 1];
    const d = last ? distanceNm(last, f.lngLat) : Infinity;
    if (!last || d * 1852 > 10) {
      if (last && d < 5) trackLenNm += d; // 5 nm üstü sıçrama: mesafeye ekleme
      trackCoords.push([+f.lngLat[0].toFixed(6), +f.lngLat[1].toFixed(6)]);
      refreshTrack();
      if (Date.now() - trackSaveT > 10000) { saveTrack(); trackSaveT = Date.now(); }
    }
  }

  showCoords({ lng: f.lngLat[0], lat: f.lngLat[1] });
  updateInstruments();
  planner.onFix(f);
  if (follow) map.easeTo({ center: f.lngLat, zoom: first ? Math.max(map.getZoom(), 13) : map.getZoom(), duration: first ? 1200 : 900, easing: (t) => t });
}

const gps = new GpsSource(onFix, (msg, code) => {
  toast(t(msg), 4000);
  if (code === 1) stopGps();
});

async function startGps() {
  setFollow(true);
  locateBtn.classList.add('waiting');
  instruments.hidden = false;
  statusText.textContent = t('Konum aranıyor…');
  dropSimTrack();
  trackCoords = null; // ilk konumda yeni iz parçası başlar
  if (settings.sim) gps.startSim(fix?.lngLat || [map.getCenter().lng, map.getCenter().lat]);
  else gps.start();
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
}
function stopGps() {
  gps.stop();
  saveTrack();
  trackCoords = null;
  dropSimTrack();
  fix = null;
  boat.remove();
  map.getSource('accuracy')?.setData(EMPTY);
  setFollow(false);
  locateBtn.classList.remove('waiting');
  instruments.hidden = true;
  statusText.textContent = t('GPS kapalı');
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

/* ---------- Rota ---------- */
const routeBar = $('routeBar');
const pad3 = (n) => String(Math.round(n) % 360).padStart(3, '0');
function fmtDur(hours) {
  if (!isFinite(hours)) return '--';
  const m = Math.round(hours * 60);
  if (m < 1) return t('<1 dk');
  return m < 60 ? t('{m} dk', { m }) : t('{h} sa {m} dk', { h: Math.floor(m / 60), m: String(m % 60).padStart(2, '0') });
}
const clock = (hours) => new Date(Date.now() + hours * 3600000).toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit' });

const planner = new RoutePlanner({
  map, settings, save, toast,
  getFix: () => fix,
  onChange: () => { renderRouteBar(); if (currentSheet === 'route') openSheet('route'); },
  onNav: () => renderRouteBar(),
});
// Simülasyonda sanal tekne aktif rotayı takip etsin
gps.simSteer = () => planner.nav()?.btw ?? null;
if (map.isStyleLoaded()) planner.addLayers(BASES[settings.base].dark);
planner._renderMarkers();

function renderRouteBar() {
  const nav = planner.nav();
  const n = planner.points.length;
  if (auto.mode) {
    routeBar.innerHTML = '';
    const title = auto.mode === 'busy' ? t('Rota hesaplanıyor…') : auto.mode === 'start' ? t('Başlangıç noktasına dokun') : t('Varış noktasına dokun');
    const sub = auto.mode === 'busy' ? t('Derinlik verisi indiriliyor, kara ve sığlıklar ayıklanıyor')
      : t('Kara ve {d} m’den sığ sular atlanacak', { d: minDepth().toFixed(1) });
    routeBar.append(
      h(`<div class="rb-main"><div class="rb-title">${title}</div><div class="rb-sub">${sub}</div></div>`),
      h(`<button class="rb-btn secondary" id="rbCancel" type="button">${t('İptal')}</button>`),
    );
    $('rbCancel').onclick = cancelAuto;
    routeBar.hidden = false;
  } else if (planner.editing) {
    const tot = planner.total();
    const spd = planner.speed();
    routeBar.innerHTML = '';
    routeBar.append(
      h(`<div class="rb-main">
          <div class="rb-title">${n ? `${n} waypoint · ${planner.fmtDist(tot)}` : t('Haritaya dokunarak waypoint ekle')}</div>
          <div class="rb-sub">${n > 1 ? t('{s} kn ile {d}', { s: spd.toFixed(1), d: fmtDur(tot / spd) }) : t('Noktaları sürükleyerek taşıyabilirsin')}</div>
        </div>`),
      h(`<button class="rb-btn secondary" id="rbUndo" type="button">${t('Geri al')}</button>`),
      h(`<button class="rb-btn" id="rbDone" type="button">${t('Bitti')}</button>`),
    );
    $('rbUndo').disabled = !n;
    $('rbUndo').onclick = () => planner.undo();
    $('rbDone').onclick = () => { planner.stopEditing(); if (planner.points.length > 1) { setTab('route'); openSheet('route'); } };
    routeBar.hidden = false;
  } else if (planner.activeIdx !== null) {
    routeBar.innerHTML = '';
    const body = nav
      ? `<div class="rb-title">WP${nav.idx + 1} · ${planner.fmtDist(nav.dtw)} · ${pad3(nav.btw)}°</div>
         <div class="rb-sub">${t('Kalan')} ${planner.fmtDist(nav.remain)} · ETA ${fix && fix.sog > 0.5 ? clock(nav.remain / fix.sog) + ' (' + fmtDur(nav.remain / fix.sog) + ')' : '--'}</div>`
      : `<div class="rb-title">${t('Seyir hazır')} · WP${planner.activeIdx + 1}</div><div class="rb-sub">${t('Konum bekleniyor, GPS’i aç')}</div>`;
    routeBar.append(h(`<div class="rb-main">${body}</div>`), h(`<button class="rb-btn danger" id="rbStop" type="button">${t('Bitir')}</button>`));
    $('rbStop').onclick = () => planner.stopNav();
    routeBar.hidden = false;
  } else {
    routeBar.hidden = true;
  }
  document.body.classList.toggle('has-route-bar', !routeBar.hidden);
}

function stepper(value, onChange, { unit = 'kn', step = 0.5, min = 0.5, max = 40 } = {}) {
  const el = h(`<div class="stepper"><button type="button" aria-label="-">−</button><span></span><button type="button" aria-label="+">+</button></div>`);
  const [minus, plus] = el.querySelectorAll('button');
  const span = el.querySelector('span');
  let v = value;
  const show = () => { span.textContent = `${v.toFixed(1)} ${unit}`; };
  minus.onclick = () => { v = Math.max(min, +(v - step).toFixed(2)); show(); onChange(v); };
  plus.onclick = () => { v = Math.min(max, +(v + step).toFixed(2)); show(); onChange(v); };
  show();
  return el;
}

function renderRouteSheet(root) {
  const pts = planner.points;
  const legs = planner.legs();
  const tot = planner.total();
  root.append(h(`<h2>${planner.name ? escapeHtml(planner.name) : t('Rota')}</h2>`));

  if (pts.length < 2) {
    root.append(h(`<p class="lead">${t('Haritaya dokunarak waypoint ekle. Her bacağın mesafesi, kerterizi, toplam mesafe ve tahmini süre burada görünecek.')}</p>`));
    const acts = h('<div class="actions"></div>');
    const a = h(`<button class="big-btn" type="button">${t('Otomatik rota')}</button>`);
    a.onclick = () => { closeSheet(); startAuto(); };
    const b = h(`<button class="big-btn secondary" type="button">${t('Elle çiz')}</button>`);
    b.onclick = () => { closeSheet(); planner.startEditing(); };
    acts.append(a, b);
    root.append(h(`<p class="lead">${t('<b>Otomatik rota:</b> başlangıç ve varışı seç, Hydron ada, kara ve sığlıklardan kaçınan en kısa yolu çizsin. GPS açıksa başlangıç bulunduğun yerdir.')}</p>`), acts);
  } else {
    const spd = planner.speed();
    // Özet
    root.append(h(`<div class="summary">
      <div><span class="s-val">${planner.fmtDist(tot).split(' ')[0]}</span><span class="s-lbl">${settings.distUnit === 'km' ? 'km' : 'nm'} ${t('toplam')}</span></div>
      <div><span class="s-val">${legs.length}</span><span class="s-lbl">${t('bacak')}</span></div>
      <div><span class="s-val">${fmtDur(tot / spd)}</span><span class="s-lbl">${t('{s} kn ile', { s: spd.toFixed(1) })}</span></div>
      <div><span class="s-val">${clock(tot / spd)}</span><span class="s-lbl">${t('şimdi çıkarsan varış')}</span></div>
    </div>`));

    // Eylemler
    const acts = h('<div class="actions"></div>');
    const navBtn = h(`<button class="big-btn" type="button">${planner.activeIdx !== null ? t('Seyri bitir') : t('Seyre başla')}</button>`);
    navBtn.onclick = () => {
      if (planner.activeIdx !== null) return planner.stopNav();
      closeSheet();
      if (settings.sim) {
        // Simülasyonda sanal tekne her zaman rotanın başından yola çıksın
        // (aksi halde bulunduğu yerden sıradaki noktaya dümdüz, adaların üzerinden gider)
        gps.stop();
        fix = null;
        map.jumpTo({ center: planner.points[0] });
        planner.startNav();
        startGps();
      } else {
        planner.startNav();
        if (!gps.active) startGps();
      }
    };
    const edit = h(`<button class="big-btn secondary" type="button">${t('Düzenle')}</button>`);
    edit.onclick = () => { closeSheet(); planner.startEditing(); planner.fit(); };
    const del = h(`<button class="big-btn secondary danger" type="button">${t('Sil')}</button>`);
    del.onclick = () => {
      const name = planner.name;
      if (name) planner.deleteSaved(name);
      planner.clear();
      toast(name ? t('“{n}” silindi', { n: name }) : t('Rota silindi'));
    };
    acts.append(navBtn, edit, del);
    root.append(acts);
    const re = h(`<button class="big-btn secondary" type="button" style="margin-top:-6px">${t('Engellerden kaçınarak yeniden hesapla')}</button>`);
    re.onclick = () => { closeSheet(); runAuto(pts[0], pts[pts.length - 1]); };
    const nw = h(`<button class="big-btn secondary" type="button" style="margin-top:-6px">${t('Yeni otomatik rota')}</button>`);
    nw.onclick = () => { closeSheet(); startAuto(); };
    root.append(re, nw);

    // Bacak tablosu
    root.append(h(`<div class="list-title">${t('Bacaklar')}</div>`));
    const legTable = h(`<div class="list legs"><div class="leg-row head"><span>${t('Bacak')}</span><span>${t('Kerteriz')}</span><span>${t('Mesafe')}</span><span>${t('Toplam')}</span><span>${t('Süre')}</span></div></div>`);
    legs.forEach((l) => {
      const active = planner.activeIdx === l.to - 1;
      legTable.append(h(`<div class="leg-row${active ? ' active' : ''}">
        <span>${l.from} → ${l.to}</span>
        <span>${pad3(l.brg)}°</span>
        <span>${planner.fmtDist(l.dist).split(' ')[0]}</span>
        <span>${planner.fmtDist(l.cum).split(' ')[0]}</span>
        <span>${fmtDur(l.dist / spd)}</span>
      </div>`));
    });
    root.append(legTable);
    root.append(h(`<p class="lead" style="font-size:12px;margin-top:-8px">${t('Kerterizler gerçek kuzeye göredir (°T). Mesafeler {u}.', { u: settings.distUnit === 'km' ? t('kilometre') : t('deniz mili') })}</p>`));

    // Hız
    root.append(h(`<div class="list-title">${t('Planlanan hız')}</div>`));
    const sp = h(`<div class="list"><div class="row"><span class="grow">${t('ETA hesabı için')}<div class="muted">${t('Seyirde GPS hızı kullanılır')}</div></span></div></div>`);
    sp.querySelector('.row').append(stepper(settings.planSpeed, (v) => { settings.planSpeed = v; save(); renderRouteBar(); }));
    root.append(sp);

    // Kaydet
    root.append(h(`<div class="list-title">${t('Kaydet')}</div>`));
    const sv = h(`<div class="list"><form class="row save-row"><input id="routeName" type="text" placeholder="${t('Rota adı (ör. Moda – Adalar)')}" maxlength="40" autocomplete="off"><button class="row-btn" type="submit" style="width:auto">${t('Kaydet')}</button></form></div>`);
    sv.querySelector('input').value = planner.name;
    sv.querySelector('form').onsubmit = (e) => {
      e.preventDefault();
      const name = sv.querySelector('input').value.trim() || `${t('Rota')} ${new Date().toLocaleDateString(LOCALE)}`;
      planner.saveAs(name);
      toast(t('“{n}” kaydedildi', { n: name }));
      openSheet('route');
    };
    root.append(sv);

    const more = h('<div class="list"></div>');
    const rev = h(`<div class="row"><button class="row-btn" type="button">${t('Rotayı ters çevir')}</button></div>`);
    rev.querySelector('button').onclick = () => planner.reverse();
    const fitB = h(`<div class="row"><button class="row-btn" type="button">${t('Rotanın tamamını göster')}</button></div>`);
    fitB.querySelector('button').onclick = () => { closeSheet(); planner.fit(); };
    more.append(rev, fitB);
    root.append(more);
  }

  // Tekne / güvenlik
  root.append(h(`<div class="list-title">${t('Otomatik rota · tekne')}</div>`));
  const tk = h('<div class="list"></div>');
  const r1 = h(`<div class="row"><span class="grow">${t('Su çekimi')}<div class="muted">${t('Teknenin salma derinliği')}</div></span></div>`);
  r1.append(stepper(settings.draft, (v) => { settings.draft = v; save(); depthLayer.restyle(); }, { unit: 'm', step: 0.1, min: 0.3, max: 15 }));
  const r2 = h(`<div class="row"><span class="grow">${t('Güvenlik payı')}<div class="muted">${t('Salma altında bırakılacak su')}</div></span></div>`);
  r2.append(stepper(settings.safety, (v) => { settings.safety = v; save(); depthLayer.restyle(); }, { unit: 'm', step: 0.5, min: 0, max: 10 }));
  tk.append(r1, r2);
  root.append(tk);
  root.append(h(`<p class="lead" style="font-size:12px;margin-top:-8px">${t('Derinlik: EMODnet Bathymetry (~115 m çözünürlük, Avrupa denizleri). Resmi seyir haritasının yerine geçmez; dar kanal ve limanlarda rotayı mutlaka gözle kontrol et.')}</p>`));

  // Kayıtlı rotalar
  const saved = planner.savedList();
  if (saved.length) {
    root.append(h(`<div class="list-title">${t('Kayıtlı rotalar')}</div>`));
    const l = h('<div class="list"></div>');
    saved.forEach((r) => {
      const row = h(`<div class="row">
        <span class="row-icon" style="background:#0fa3b1">${ICONS.route}</span>
        <button class="grow saved-open" type="button"><span class="saved-name"></span><div class="muted">${r.points.length} WP · ${planner.fmtDist(r.total)} · ${new Date(r.saved).toLocaleDateString(LOCALE)}</div></button>
        <button class="icon-btn small" type="button" aria-label="${t('Sil')}"><svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg></button>
      </div>`);
      row.querySelector('.saved-name').textContent = r.name;
      row.querySelector('.saved-open').onclick = () => { planner.load(r.name); toast(t('“{n}” açıldı', { n: r.name })); };
      row.querySelector('.icon-btn').onclick = () => {
        planner.deleteSaved(r.name);
        toast(t('“{n}” silindi', { n: r.name }));
        openSheet('route');
      };
      l.append(row);
    });
    root.append(l);
  }
}

/* ---------- Otomatik rota ---------- */
const auto = { mode: null, start: null, ctrl: null };
const minDepth = () => settings.draft + settings.safety;

function startAuto() {
  planner.stopNav();
  if (planner.editing) planner.stopEditing();
  if (fix) {
    auto.start = fix.lngLat;
    auto.mode = 'end';
    planner.points = [fix.lngLat];
  } else {
    auto.start = null;
    auto.mode = 'start';
    planner.points = [];
  }
  planner.name = '';
  planner._refresh();
  map.getCanvas().style.cursor = 'crosshair';
  renderRouteBar();
}
function cancelAuto() {
  const wasBusy = auto.mode === 'busy';
  auto.ctrl?.abort();
  auto.mode = null;
  map.getCanvas().style.cursor = '';
  if (wasBusy || planner.points.length < 2) planner.clear();
  renderRouteBar();
}
map.on('click', (e) => {
  if (auto.mode !== 'start' && auto.mode !== 'end') return;
  const p = [+e.lngLat.lng.toFixed(6), +e.lngLat.lat.toFixed(6)];
  if (auto.mode === 'start') {
    auto.start = p;
    auto.mode = 'end';
    planner.points = [p];
    planner._refresh();
    renderRouteBar();
  } else {
    runAuto(auto.start, p);
  }
});

/** Arama alanını ekrana sığdırıp haritanın su poligonlarını toplar (kıyı çizgileri) */
async function waterFeatures(box) {
  map.fitBounds([[box[0], box[1]], [box[2], box[3]]], { padding: 0, duration: 0 });
  await new Promise((r) => { if (map.loaded() && map.areTilesLoaded()) r(); else map.once('idle', r); });
  if (!map.getSource('openmaptiles')) return null;
  const f = map.querySourceFeatures('openmaptiles', { sourceLayer: 'water' });
  return f.length ? f : null;
}

async function runAuto(start, end) {
  if (dNm(start, end) < 0.05) { toast(t('Başlangıç ve varış çok yakın')); return; }
  auto.mode = 'busy';
  map.getCanvas().style.cursor = 'progress';
  planner.points = [start];
  planner._refresh();
  renderRouteBar();
  auto.ctrl = new AbortController();
  try {
    const { autoRoute } = await import('./autoroute.js'); // yalnızca gerektiğinde yüklenir
    const r = await autoRoute(start, end, minDepth(), auto.ctrl.signal, waterFeatures, (i, n) => {
      statusText.textContent = n ? t('Uzun rota · parça {i}/{n} hesaplanıyor…', { i, n }) : t('Uzun rota · deniz koridoru aranıyor…');
    });
    planner.points = r.points;
    planner.name = '';
    auto.mode = null;
    planner._refresh();
    planner.fit();
    const tot = planner.total();
    const direct = dNm(start, end);
    toast(t('Rota hazır · {d} · {n} WP · en sığ {m} m', { d: planner.fmtDist(tot), n: r.points.length, m: r.minDepth.toFixed(1) }) + (tot > direct * 1.02 ? t(' (düz hat {d})', { d: planner.fmtDist(direct) }) : '') + (r.endMoved || r.startMoved ? t(' · nokta en yakın uygun suya taşındı') : ''), 7000);
  } catch (err) {
    if (err.name === 'AbortError') return;
    auto.mode = null;
    planner.points = [start];
    planner._refresh();
    toast(t(err.message || 'Rota hesaplanamadı'), 5000);
    console.warn(err);
  } finally {
    map.getCanvas().style.cursor = '';
    if (!fix) statusText.textContent = t('Harita hazır');
    auto.ctrl = null;
    renderRouteBar();
  }
}

/* ---------- Derinlik ---------- */
const depthLayer = new DepthLayer({
  map, settings,
  onStatus: (msg) => { if (!fix) statusText.textContent = msg ? t(msg) : t('Harita hazır'); },
});
if (map.isStyleLoaded()) depthLayer.addLayers(BASES[settings.base].dark);

function depthLegend() {
  const S = settings.draft + settings.safety;
  const el = h(`<div class="legend"><div class="legend-title">${t('Derinlik · güvenlik derinliği {s} m (su çekimi + pay)', { s: S.toFixed(1) })}</div><div class="legend-bands"></div></div>`);
  const bands = el.querySelector('.legend-bands');
  for (const b of depthLayer.legend()) {
    const it = h('<div class="legend-item"><span class="sw"></span><span class="lb"></span></div>');
    it.querySelector('.sw').style.background = b.color;
    if (b.safety) it.querySelector('.sw').classList.add('safety');
    it.querySelector('.lb').textContent = b.label;
    bands.append(it);
  }
  return el;
}

// Haritaya dokununca o noktanın derinliği
let depthPopup = null;
map.on('click', (e) => {
  if (planner.editing || auto.mode || !settings.depth) return;
  if (map.getLayer('fuel') && map.queryRenderedFeatures(e.point, { layers: ['fuel', 'harbours'] }).length) return;
  const r = depthLayer.depthAt(e.lngLat.lng, e.lngLat.lat);
  depthPopup?.remove();
  if (r === null) return;
  const d = r.depth;
  const S = settings.draft + settings.safety;
  const el = h(`<div class="depth-pop"><div class="dp-val"></div><div class="dp-sub"></div></div>`);
  el.querySelector('.dp-val').textContent = d <= 0 ? t('Kara') : `${r.estimated ? '≈ ' : ''}${d.toFixed(1)} m`;
  el.querySelector('.dp-sub').textContent = d <= 0 ? t('Deniz seviyesi üstü')
    : r.estimated ? t('Tahmini: kıyıya yakın ölçüm yok, dikkatli seyret')
    : d < S ? t('Güvenlik derinliğinden sığ ({s} m)', { s: S.toFixed(1) }) : t('Teknen için yeterli derinlik');
  if ((d > 0 && d < S) || r.estimated) el.classList.add('warn');
  depthPopup = new maplibregl.Popup({ offset: 10, closeButton: false, className: 'glass-popup' }).setLngLat(e.lngLat).setDOMContent(el).addTo(map);
});

/* ---------- Deniz ve hava koşulları ---------- */
const flowLayer = new FlowLayer({ map, settings, onStatus: (msg) => { if (!fix && msg) statusText.textContent = t(msg); else if (!fix) statusText.textContent = t('Harita hazır'); } });
if (map.isStyleLoaded()) flowLayer.addLayers(BASES[settings.base].dark);
const wx = { hour: 0, cond: null, at: null, time: 0, loading: false, error: '' };

const arrowSvg = (deg) => `<svg class="wx-arrow" viewBox="0 0 24 24" style="transform:rotate(${deg}deg)"><path d="M12 3l6 8h-4v10h-4V11H6z"/></svg>`;
const fmtLL = ([lng, lat]) => `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? t('K') : t('G')} ${Math.abs(lng).toFixed(2)}°${lng >= 0 ? t('D') : t('B')}`;

async function loadConditions(force = false) {
  const p = fix ? fix.lngLat : [map.getCenter().lng, map.getCenter().lat];
  const fresh = wx.cond && Date.now() - wx.time < 30 * 60000 && dNm(wx.at, p) < 3;
  if (fresh && !force) return;
  wx.loading = true; wx.error = '';
  if (currentSheet === 'data') openSheet('data');
  try {
    [wx.cond] = await fetchConditions([p]);
    wx.at = p; wx.time = Date.now();
  } catch (e) {
    wx.error = e.message;
  }
  wx.loading = false;
  if (currentSheet === 'data') openSheet('data');
}

function renderDataSheet(root) {
  root.append(h(`<h2>${t('Deniz koşulları')}</h2>`));
  const where = fix ? t('Konumun') : t('Harita merkezi');
  root.append(h(`<p class="lead">${where}${wx.at ? ' · ' + fmtLL(wx.at) : ''}</p>`));

  root.append(segmented([[0, t('Şimdi')], [3, t('+3 sa')], [6, t('+6 sa')], [12, '+12'], [24, '+24'], [48, '+48']], wx.hour, (v) => {
    wx.hour = v; flowLayer.setHour(v); renderCards();
  }));
  const cards = h('<div class="wx-grid"></div>');
  root.append(cards);
  const chart = h('<div></div>');
  root.append(chart);

  root.append(h(`<div class="list-title">${t('Haritada göster')}</div>`));
  root.append(segmented([['off', t('Kapalı')], ['wind', t('Rüzgâr')], ['wave', t('Dalga')], ['current', t('Akıntı')]], flowLayer.mode, (v) => {
    flowLayer.setMode(v); save();
    if (v !== 'off') toast(t({ wind: 'Rüzgâr okları: rüzgârın estiği yön', wave: 'Dalga okları: dalgaların ilerlediği yön', current: 'Akıntı okları: akıntının aktığı yön' }[v]));
  }));
  root.append(h(`<div class="wx-legend">${['Sakin', 'Orta', 'Kuvvetli', 'Tehlikeli'].map((x, i) => `<span><i style="background:${LEVEL_COLORS[i]}"></i>${t(x)}</span>`).join('')}</div>`));
  const re = h(`<div class="list"><div class="row"><button class="row-btn" type="button">${t('Verileri yenile')}</button></div></div>`);
  re.querySelector('button').onclick = () => loadConditions(true);
  root.append(re);
  root.append(h(`<p class="lead" style="font-size:12px">${t('Veri: <a href="https://open-meteo.com" target="_blank" rel="noopener">Open-Meteo</a> (Copernicus Marine, DWD, NOAA modelleri). Tahmindir; seyir öncesi resmi denizcilik bültenini de kontrol et.')}</p>`));

  function renderCards() {
    cards.innerHTML = '';
    chart.innerHTML = '';
    if (wx.loading && !wx.cond) { cards.append(h(`<div class="wx-empty">${t('Yükleniyor…')}</div>`)); return; }
    if (wx.error && !wx.cond) { cards.append(h(`<div class="wx-empty">${escapeHtml(t(wx.error))}</div>`)); return; }
    const c = wx.cond;
    if (!c) return;
    const i = hourIndex(c, wx.hour);
    if (i < 0) { cards.append(h(`<div class="wx-empty">${t('Bu saat için veri yok')}</div>`)); return; }
    const card = (title, val, unit, sub, lvl) => h(`<div class="wx-card"><div class="wx-h">${title}${lvl != null ? `<i style="background:${LEVEL_COLORS[lvl]}"></i>` : ''}</div><div class="wx-v">${val}<small>${unit}</small></div><div class="wx-s">${sub}</div></div>`);
    const n = (v, d = 1) => (v == null ? '--' : v.toFixed(d));
    cards.append(
      card(t('Rüzgâr'), n(c.windV[i], 0), 'kn', c.windV[i] == null ? t('Veri yok') : `${arrowSvg((c.windDir[i] ?? 0) + 180)} ${t('{d}’den · hamle {g} kn', { d: compass(c.windDir[i]), g: n(c.gust[i], 0) })}`, level('wind', c.windV[i])),
      card(t('Dalga'), n(c.waveH[i]), 'm', c.waveH[i] == null ? t('Kara / veri yok') : `${arrowSvg((c.waveDir[i] ?? 0) + 180)} ${t('{d}’den · {p} sn', { d: compass(c.waveDir[i]), p: n(c.waveT[i]) })}`, level('wave', c.waveH[i])),
      card(t('Akıntı'), n(c.curV[i]), 'kn', c.curV[i] == null ? t('Veri yok') : `${arrowSvg(c.curDir[i] ?? 0)} ${t('{d} yönüne', { d: compass(c.curDir[i]) })}`, level('current', c.curV[i])),
      card(t('Su sıcaklığı'), n(c.sst[i]), '°C', c.sst[i] == null ? t('Veri yok') : t('Deniz yüzeyi'), null),
    );
    // Önümüzdeki 24 saat
    const i0 = hourIndex(c, 0);
    if (i0 < 0) return;
    const hours = [...Array(24).keys()].map((k) => i0 + k).filter((k) => k < c.time.length);
    const maxW = Math.max(10, ...hours.map((k) => c.windV[k] || 0));
    const maxH = Math.max(1, ...hours.map((k) => c.waveH[k] || 0));
    const row = (label, vals, max, kind, unit) => `<div class="wx-row"><div class="wx-row-l">${label}</div><div class="wx-bars">${vals.map((v, k) => `<span title="${v == null ? '' : v.toFixed(1) + ' ' + unit}" class="${hours[k] - i0 === wx.hour ? 'sel' : ''}" style="height:${v == null ? 0 : Math.max(6, (v / max) * 100)}%;background:${LEVEL_COLORS[level(kind, v)]}"></span>`).join('')}</div></div>`;
    chart.append(h(`<div class="wx-chart">
      <div class="list-title" style="margin-left:0">${t('Önümüzdeki 24 saat')}</div>
      ${row(`${t('Rüzgâr')}<br><b>${Math.round(maxW)}</b> kn`, hours.map((k) => c.windV[k]), maxW, 'wind', 'kn')}
      ${row(`${t('Dalga')}<br><b>${maxH.toFixed(1)}</b> m`, hours.map((k) => c.waveH[k]), maxH, 'wave', 'm')}
      <div class="wx-hours">${hours.map((k, j) => `<span>${j % 6 === 0 ? c.time[k].slice(11, 13) : ''}</span>`).join('')}</div>
    </div>`));
  }
  renderCards();
  if (!wx.loading) loadConditions();
}

/* ---------- Yakıt istasyonları ---------- */
const fuelLayer = new FuelLayer({
  map, settings,
  onRouteTo: (dest) => runAuto(fix ? fix.lngLat : [map.getCenter().lng, map.getCenter().lat], dest),
});
if (map.isStyleLoaded()) fuelLayer.addLayers(BASES[settings.base].dark);

/* ---------- Üyelik ve grup içi konum paylaşımı ---------- */
const account = new Account({
  map,
  getOwn: () => (fix ? { lngLat: fix.lngLat, sog: fix.sog, cog: fix.cog } : null),
  onChange: () => { if (currentSheet === 'account' || currentSheet === 'settings') openSheet(currentSheet); },
});
if (map.isStyleLoaded()) account.addLayers(BASES[settings.base].dark);
mountAuthGate(account, { h, toast, switchRow });

/* ---------- AIS gemileri ---------- */
const aisLayer = new AisLayer({ map, settings, getOwn: () => (fix ? { lngLat: fix.lngLat, sog: fix.sog, cog: fix.cog } : null) });
let aisWarned = 0;
aisLayer.onDanger = (n) => {
  if (n > aisWarned) { toast(t('Dikkat: {n} gemi yakın geçecek (CPA < 0,5 nm)', { n })); navigator.vibrate?.(300); }
  aisWarned = n;
};
if (map.isStyleLoaded()) aisLayer.addLayers(BASES[settings.base].dark);
aisLayer.onStatus = (st) => {
  const el = document.querySelector('.ais-status');
  if (!el) return;
  const label = { connecting: t('Bağlanıyor…'), open: t('Bağlı · {n} gemi', { n: aisLayer.targets.size }), error: t('Bağlanamadı'), closed: t('Bağlantı koptu, yeniden deneniyor') };
  el.textContent = label[st] || '';
};
if (settings.ais === 'demo') { settings.ais = 'off'; save(); }
aisLayer.start();

function escapeHtml(s) { return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
renderRouteBar();

applyTheme();

/* ---------- Çevrimdışı destek ---------- */
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`));
}
window.__hydron = { runAuto: (a, b) => runAuto(a, b), planner, waterFeatures, AR };
