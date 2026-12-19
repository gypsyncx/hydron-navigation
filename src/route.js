import * as maplibregl from 'maplibre-gl';
import { distanceNm, bearing, NM_TO_KM } from './geo.js';
import { t } from './i18n.js';

const EMPTY = { type: 'FeatureCollection', features: [] };
const ARRIVE_NM = 0.05; // waypoint'e ~90 m yaklaşınca sıradakine geç

/**
 * Rota planlama ve aktif seyir.
 * deps: { map, settings, save, toast, getFix, onChange }
 */
export class RoutePlanner {
  constructor(deps) {
    Object.assign(this, deps);
    const saved = JSON.parse(localStorage.getItem('hydron.route.current') || 'null');
    this.points = saved?.points || [];       // [[lng, lat], ...]
    this.name = saved?.name || '';
    this.editing = false;
    this.activeIdx = saved?.activeIdx ?? null; // seyirde hedeflenen waypoint
    this.markers = [];
    this.labels = [];
    this.map.on('click', (e) => this._onMapClick(e));
    this.map.on('zoomend', () => this._updateLabelVisibility());
  }

  /* ----- Harita katmanları (stil değişince yeniden eklenir) ----- */
  addLayers(dark) {
    const map = this.map;
    if (map.getSource('route')) return;
    map.addSource('route', { type: 'geojson', data: this._lineGeo() });
    map.addSource('route-nav', { type: 'geojson', data: EMPTY });
    map.addLayer({
      id: 'route-casing', type: 'line', source: 'route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': dark ? '#0b2545' : '#ffffff', 'line-width': 7, 'line-opacity': 0.9 },
    });
    map.addLayer({
      id: 'route', type: 'line', source: 'route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#0fa3b1', 'line-width': 4 },
    });
    map.addLayer({
      id: 'route-nav', type: 'line', source: 'route-nav',
      layout: { 'line-cap': 'round' },
      paint: { 'line-color': '#ff9500', 'line-width': 3, 'line-dasharray': [2, 1.5] },
    });
  }

  _lineGeo() {
    return { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: this.points.length > 1 ? this.points : [] } };
  }

  /* ----- Hesaplar ----- */
  legs() {
    const out = [];
    let cum = 0;
    for (let i = 1; i < this.points.length; i++) {
      const a = this.points[i - 1], b = this.points[i];
      const d = distanceNm(a, b);
      cum += d;
      out.push({ from: i, to: i + 1, dist: d, brg: bearing(a, b), cum, mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] });
    }
    return out;
  }
  total() { return this.legs().reduce((s, l) => s + l.dist, 0); }

  /** ETA hesabında kullanılacak hız: seyirdeysek gerçek hız, değilse planlanan */
  speed() {
    const f = this.getFix();
    return f && f.sog > 1 ? f.sog : this.settings.planSpeed;
  }

  /** Aktif seyir bilgisi: sıradaki waypoint'e mesafe, kerteriz, kalan toplam */
  nav() {
    const f = this.getFix();
    if (this.activeIdx === null || !f || !this.points[this.activeIdx]) return null;
    const wp = this.points[this.activeIdx];
    const dtw = distanceNm(f.lngLat, wp);
    let remain = dtw;
    for (let i = this.activeIdx + 1; i < this.points.length; i++) remain += distanceNm(this.points[i - 1], this.points[i]);
    return { idx: this.activeIdx, dtw, btw: bearing(f.lngLat, wp), remain };
  }

  /* ----- Düzenleme ----- */
  startEditing() {
    this.editing = true;
    this.map.getCanvas().style.cursor = 'crosshair';
    this._renderMarkers();
    this.onChange();
  }
  stopEditing() {
    this.editing = false;
    this.map.getCanvas().style.cursor = '';
    this._renderMarkers();
    this._persist();
    this.onChange();
  }
  undo() {
    if (!this.points.length) return;
    this.points.pop();
    this._fixActive();
    this._refresh();
  }
  clear() {
    this.points = [];
    this.name = '';
    this.activeIdx = null;
    this._refresh();
  }
  reverse() {
    this.points.reverse();
    if (this.activeIdx !== null) this.activeIdx = 1;
    this._refresh();
  }
  removeAt(i) {
    this.points.splice(i, 1);
    this._fixActive();
    this._refresh();
  }
  _fixActive() {
    if (this.activeIdx !== null && this.activeIdx >= this.points.length) this.activeIdx = this.points.length ? this.points.length - 1 : null;
    if (this.points.length < 2) this.activeIdx = null;
  }

  _onMapClick(e) {
    if (!this.editing) return;
    this.points.push([+e.lngLat.lng.toFixed(6), +e.lngLat.lat.toFixed(6)]);
    if (navigator.vibrate) navigator.vibrate(8);
    this._refresh();
  }

  /* ----- Seyir ----- */
  startNav() {
    if (this.points.length < 2) return;
    // En yakın waypoint'ten sonrakini hedefle (başlangıçtaysak 2. nokta)
    const f = this.getFix();
    let idx = 1;
    if (f) {
      let best = Infinity;
      this.points.forEach((p, i) => { const d = distanceNm(f.lngLat, p); if (d < best) { best = d; idx = i; } });
      if (idx === 0 || (best < ARRIVE_NM && idx < this.points.length - 1)) idx += 1;
    }
    this.activeIdx = idx;
    this._refresh();
  }
  stopNav() {
    this.activeIdx = null;
    this.map.getSource('route-nav')?.setData(EMPTY);
    this._refresh();
  }
  /** Her GPS konumunda çağrılır */
  onFix(f) {
    if (this.activeIdx === null) return;
    const wp = this.points[this.activeIdx];
    if (!wp) return;
    if (distanceNm(f.lngLat, wp) < ARRIVE_NM) {
      if (this.activeIdx < this.points.length - 1) {
        this.activeIdx += 1;
        this.toast(t('WP{a} geçildi · sıradaki WP{b}', { a: this.activeIdx, b: this.activeIdx + 1 }));
        if (navigator.vibrate) navigator.vibrate([60, 60, 60]);
        this._renderMarkers();
        this._persist();
      } else {
        this.toast(t('Varış noktasına ulaşıldı'));
        if (navigator.vibrate) navigator.vibrate([120, 80, 120]);
        this.activeIdx = null;
        this.map.getSource('route-nav')?.setData(EMPTY);
        this._refresh();
        return;
      }
    }
    this.map.getSource('route-nav')?.setData({
      type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [f.lngLat, this.points[this.activeIdx]] },
    });
    this.onNav(); // yalnızca rota çubuğunu güncelle (açık sayfayı yeniden çizme)
  }

  /* ----- Kayıtlı rotalar ----- */
  savedList() { return JSON.parse(localStorage.getItem('hydron.routes') || '[]'); }
  saveAs(name) {
    const list = this.savedList().filter((r) => r.name !== name);
    list.unshift({ name, points: this.points, total: this.total(), saved: Date.now() });
    localStorage.setItem('hydron.routes', JSON.stringify(list.slice(0, 50)));
    this.name = name;
    this._persist();
  }
  load(name) {
    const r = this.savedList().find((x) => x.name === name);
    if (!r) return;
    this.points = r.points.map((p) => [...p]);
    this.name = r.name;
    this.activeIdx = null;
    this._refresh();
    this.fit();
  }
  deleteSaved(name) {
    localStorage.setItem('hydron.routes', JSON.stringify(this.savedList().filter((r) => r.name !== name)));
  }
  fit() {
    if (this.points.length < 2) return;
    const b = new maplibregl.LngLatBounds(this.points[0], this.points[0]);
    this.points.forEach((p) => b.extend(p));
    this.map.fitBounds(b, { padding: { top: 180, bottom: 260, left: 40, right: 90 }, duration: 800, maxZoom: 14 });
  }

  /* ----- Çizim ----- */
  _refresh() {
    this.map.getSource('route')?.setData(this._lineGeo());
    this._renderMarkers();
    this._persist();
    this.onChange();
  }
  _persist() {
    localStorage.setItem('hydron.route.current', JSON.stringify({ points: this.points, name: this.name, activeIdx: this.activeIdx }));
  }

  fmtDist(nm) {
    return this.settings.distUnit === 'km' ? `${(nm * NM_TO_KM).toFixed(2)} km` : `${nm.toFixed(2)} nm`;
  }

  _renderMarkers() {
    this.markers.forEach((m) => m.remove());
    this.labels.forEach((m) => m.remove());
    this.markers = [];
    this.labels = [];
    const last = this.points.length - 1;
    this.points.forEach((p, i) => {
      const el = document.createElement('div');
      el.className = 'wp' + (i === 0 ? ' start' : '') + (i === last && i > 0 ? ' end' : '') + (i === this.activeIdx ? ' active' : '') + (this.editing ? ' editing' : '');
      el.textContent = String(i + 1);
      const m = new maplibregl.Marker({ element: el, draggable: this.editing }).setLngLat(p).addTo(this.map);
      m.on('drag', () => {
        const ll = m.getLngLat();
        this.points[i] = [+ll.lng.toFixed(6), +ll.lat.toFixed(6)];
        this.map.getSource('route')?.setData(this._lineGeo());
        this._renderLabels();
      });
      m.on('dragend', () => this._refresh());
      el.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (this.editing) this._wpMenu(i, p);
      });
      this.markers.push(m);
    });
    this._renderLabels();
  }

  _renderLabels() {
    this.labels.forEach((m) => m.remove());
    this.labels = [];
    this.legs().forEach((l) => {
      const el = document.createElement('div');
      el.className = 'leg-label';
      el.textContent = `${this.fmtDist(l.dist)} · ${String(Math.round(l.brg) % 360).padStart(3, '0')}°`;
      this.labels.push(new maplibregl.Marker({ element: el }).setLngLat(l.mid).addTo(this.map));
    });
    this._updateLabelVisibility();
  }
  _updateLabelVisibility() {
    // Küçük ölçekte etiketler üst üste binmesin
    // Ekranda kısa görünen bacakların etiketini gizle (üst üste binmesin)
    const legs = this.legs();
    this.labels.forEach((m, i) => {
      const l = legs[i];
      if (!l) return;
      const a = this.map.project(this.points[l.from - 1]), b = this.map.project(this.points[l.to - 1]);
      m.getElement().style.display = Math.hypot(a.x - b.x, a.y - b.y) < 110 ? 'none' : '';
    });
  }

  _wpMenu(i, p) {
    this.popup?.remove();
    const el = document.createElement('div');
    el.className = 'wp-menu';
    const title = document.createElement('div');
    title.className = 'wp-menu-title';
    title.textContent = `WP${i + 1}`;
    const del = document.createElement('button');
    del.type = 'button';
    del.textContent = t('Waypoint’i sil');
    del.onclick = () => { this.popup.remove(); this.removeAt(i); };
    el.append(title, del);
    this.popup = new maplibregl.Popup({ offset: 18, closeButton: false, className: 'glass-popup' }).setLngLat(p).setDOMContent(el).addTo(this.map);
  }
}
