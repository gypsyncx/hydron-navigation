import * as maplibregl from 'maplibre-gl';
import { createClient } from '@supabase/supabase-js';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';
import { t } from './i18n.js';
import { distanceNm } from './geo.js';

/**
 * Üyelik (Supabase Auth), profil (ad, tekne), gruplar ve grup içi konum paylaşımı.
 * Konum yalnızca kullanıcı paylaşımı açtıysa ve yalnızca aynı gruptaki üyelere görünür
 * (kurallar veritabanında: backend/supabase-schema.sql).
 */
const PUBLISH_MS = 20000;       // konumu en sık 20 sn'de bir gönder
const STALE_MS = 30 * 60000;    // 30 dk'dan eski konumlar soluk gösterilir

export class Account {
  constructor({ map, getOwn, onChange }) {
    this.map = map;
    this.getOwn = getOwn;
    this.onChange = onChange || (() => {});
    this.configured = !!(SUPABASE_URL && SUPABASE_KEY);
    this.session = null;
    this.profile = null;
    this.groups = [];
    this.members = new Map(); // user_id → { profile, pos }
    this.lastPublish = 0;
    if (!this.configured) return;
    // "Beni hatırla": oturum localStorage'da kalır (otomatik giriş); kapalıysa sekme/uygulama kapanınca silinir.
    // Parolanın kendisi hiçbir yerde saklanmaz.
    const store = () => (localStorage.getItem('hydron.remember') === '0' ? sessionStorage : localStorage);
    const storage = {
      getItem: (k) => localStorage.getItem(k) ?? sessionStorage.getItem(k),
      setItem: (k, v) => { const s = store(); s.setItem(k, v); (s === localStorage ? sessionStorage : localStorage).removeItem(k); },
      removeItem: (k) => { localStorage.removeItem(k); sessionStorage.removeItem(k); },
    };
    this.sb = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: true, autoRefreshToken: true, storage } });
    this.ready = new Promise((resolve) => {
      this.sb.auth.onAuthStateChange((e, session) => {
        const changed = session?.user?.id !== this.session?.user?.id;
        this.session = session;
        if (e === 'INITIAL_SESSION') resolve();
        if (changed) this._load();
        this.onAuth?.(!!session);
      });
    });
    map.on('click', 'members', (e) => this._popup(e.features[0].properties.id));
    map.on('mouseenter', 'members', () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', 'members', () => { map.getCanvas().style.cursor = ''; });
    setInterval(() => this._refresh(), 30000);
  }

  get user() { return this.session?.user || null; }

  /* ---------- Giriş / kayıt ---------- */
  async signUp(email, password, fullName, boatName) {
    const { data, error } = await this.sb.auth.signUp({ email, password, options: { data: { full_name: fullName, boat_name: boatName }, emailRedirectTo: location.origin + location.pathname } });
    if (error) throw error;
    return { needsConfirm: !data.session };
  }
  setRemember(on) { localStorage.setItem('hydron.remember', on ? '1' : '0'); }
  get remember() { return localStorage.getItem('hydron.remember') !== '0'; }

  async signIn(email, password) {
    const { error } = await this.sb.auth.signInWithPassword({ email, password });
    if (error) throw error;
  }
  async signOut() {
    await this.sb.auth.signOut();
    this.profile = null; this.groups = []; this.members.clear();
    this._refresh(); this.onChange();
  }
  async resetPassword(email) {
    const { error } = await this.sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname });
    if (error) throw error;
  }

  /* ---------- Profil ve gruplar ---------- */
  async _load() {
    this.channel?.unsubscribe();
    this.channel = null;
    this.members.clear();
    if (!this.user) { this.profile = null; this.groups = []; this._refresh(); this.onChange(); return; }
    const { data: prof } = await this.sb.from('profiles').select('*').eq('id', this.user.id).maybeSingle();
    this.profile = prof || { id: this.user.id, full_name: '', boat_name: '', boat_type: '', sharing: false };
    await this.loadGroups();
    await this.loadMembers();
    // Grup arkadaşlarının konum değişiklikleri canlı gelir (kurallar burada da geçerli)
    this.channel = this.sb.channel('positions')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'positions' }, (p) => {
        const row = p.new && p.new.user_id ? p.new : null;
        if (!row || row.user_id === this.user?.id) return;
        const m = this.members.get(row.user_id);
        if (m) { m.pos = row; this._refresh(); } else this.loadGroups().then(() => this.loadMembers());
      })
      .subscribe();
    this._refresh();
    this.onChange();
  }

  async saveProfile(patch) {
    const { error } = await this.sb.from('profiles').update(patch).eq('id', this.user.id);
    if (error) throw error;
    Object.assign(this.profile, patch);
    if (patch.sharing === false) await this.sb.from('positions').delete().eq('user_id', this.user.id);
    if (patch.sharing) { this.lastPublish = 0; this.publish(); }
    this.onChange();
  }

  async loadGroups() {
    const { data: groups } = await this.sb.from('groups').select('id,name,invite_code,owner').order('created_at');
    const { data: mem } = await this.sb.from('group_members').select('group_id,user_id');
    const ids = [...new Set((mem || []).map((m) => m.user_id))];
    const { data: profs } = ids.length ? await this.sb.from('profiles').select('id,full_name,boat_name,boat_type,sharing').in('id', ids) : { data: [] };
    const byId = new Map((profs || []).map((p) => [p.id, p]));
    this.groups = (groups || []).map((g) => ({ ...g, members: (mem || []).filter((m) => m.group_id === g.id).map((m) => byId.get(m.user_id) || { id: m.user_id, full_name: '?', boat_name: '' }) }));
    this.profilesById = byId;
  }

  async createGroup(name) {
    const { error } = await this.sb.from('groups').insert({ name });
    if (error) throw error;
    await this.loadGroups(); this.onChange();
  }
  async joinGroup(code) {
    const { error } = await this.sb.rpc('join_group', { code });
    if (error) throw new Error(/invalid_code/.test(error.message) ? t('Davet kodu bulunamadı') : error.message);
    await this.loadGroups(); await this.loadMembers(); this.onChange();
  }
  async leaveGroup(id) {
    const g = this.groups.find((x) => x.id === id);
    const { error } = g?.owner === this.user.id
      ? await this.sb.from('groups').delete().eq('id', id)
      : await this.sb.from('group_members').delete().eq('group_id', id).eq('user_id', this.user.id);
    if (error) throw error;
    await this.loadGroups(); await this.loadMembers(); this.onChange();
  }

  /* ---------- Konum ---------- */
  async loadMembers() {
    if (!this.user) return;
    const { data: pos } = await this.sb.from('positions').select('*');
    this.members.clear();
    for (const p of pos || []) {
      if (p.user_id === this.user.id) continue;
      this.members.set(p.user_id, { profile: this.profilesById?.get(p.user_id) || { full_name: '', boat_name: '' }, pos: p });
    }
    this._refresh();
  }

  /** Her GPS konumunda çağrılır; paylaşım açıksa seyrek olarak gönderir */
  async publish(force = false) {
    if (!this.user || !this.profile?.sharing) return;
    const own = this.getOwn();
    if (!own) return;
    const now = Date.now();
    if (!force && now - this.lastPublish < PUBLISH_MS) return;
    this.lastPublish = now;
    await this.sb.from('positions').upsert({ user_id: this.user.id, lng: own.lngLat[0], lat: own.lngLat[1], sog: own.sog ?? null, cog: own.cog ?? null, updated_at: new Date().toISOString() });
  }

  /* ---------- Harita ---------- */
  addLayers(dark) {
    const map = this.map;
    if (map.getSource('members')) return;
    if (!map.hasImage('member')) map.addImage('member', memberIcon('#0fa3b1'), { pixelRatio: 2 });
    if (!map.hasImage('member-old')) map.addImage('member-old', memberIcon('#8e8e93'), { pixelRatio: 2 });
    map.addSource('members', { type: 'geojson', data: this._geo() });
    map.addLayer({
      id: 'members', type: 'symbol', source: 'members',
      layout: {
        'icon-image': ['get', 'icon'], 'icon-allow-overlap': true, 'icon-size': ['interpolate', ['linear'], ['zoom'], 6, 0.7, 12, 1],
        'text-field': ['get', 'label'], 'text-font': ['Noto Sans Bold'], 'text-size': 11, 'text-offset': [0, 1.5], 'text-anchor': 'top', 'text-optional': true,
      },
      paint: { 'text-color': dark ? '#ffffff' : '#0b2545', 'text-halo-color': dark ? '#0b2545' : '#ffffff', 'text-halo-width': 1.5 },
    });
  }

  _geo() {
    const now = Date.now();
    const features = [];
    for (const [id, m] of this.members) {
      const old = now - new Date(m.pos.updated_at).getTime() > STALE_MS;
      features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [m.pos.lng, m.pos.lat] },
        properties: { id, icon: old ? 'member-old' : 'member', label: m.profile.boat_name || m.profile.full_name || '' } });
    }
    return { type: 'FeatureCollection', features };
  }

  _refresh() {
    this.map.getSource('members')?.setData(this._geo());
    if (this.pop?.isOpen() && this.popId) this._popup(this.popId, true);
  }

  _popup(id, refresh = false) {
    const m = this.members.get(id);
    if (!m) { this.pop?.remove(); return; }
    const el = document.createElement('div');
    el.className = 'fuel-pop';
    const title = document.createElement('div'); title.className = 'fp-title'; title.textContent = m.profile.boat_name || t('Tekne');
    const sub = document.createElement('div'); sub.className = 'fp-sub'; sub.textContent = [m.profile.full_name, m.profile.boat_type].filter(Boolean).join(' · ');
    el.append(title, sub);
    const row = (k, v) => {
      const r = document.createElement('div'); r.className = 'fp-row';
      const s = document.createElement('span'); s.textContent = k;
      const b = document.createElement('b'); b.textContent = v;
      r.append(s, b); el.append(r);
    };
    if (m.pos.sog != null) row(t('Hız / rota'), `${Number(m.pos.sog).toFixed(1)} kn · ${m.pos.cog != null ? Math.round(m.pos.cog) + '°' : '---'}`);
    const own = this.getOwn();
    if (own) row(t('Mesafe'), `${distanceNm(own.lngLat, [m.pos.lng, m.pos.lat]).toFixed(2)} nm`);
    row(t('Son konum'), ago(m.pos.updated_at));
    const lngLat = [m.pos.lng, m.pos.lat];
    if (refresh && this.pop) { this.pop.setLngLat(lngLat).setDOMContent(el); return; }
    this.pop?.remove();
    this.popId = id;
    this.pop = new maplibregl.Popup({ offset: 16, closeButton: false, className: 'glass-popup', maxWidth: '260px' }).setLngLat(lngLat).setDOMContent(el).addTo(this.map);
  }
}

function ago(iso) {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return t('{n} sn önce', { n: s });
  if (s < 3600) return t('{n} dk önce', { n: Math.round(s / 60) });
  if (s < 86400) return t('{n} sa önce', { n: Math.round(s / 3600) });
  return new Date(iso).toLocaleString();
}

/** Üye teknesi: yuvarlak rozet + yelken */
function memberIcon(color) {
  const s = 52;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const g = c.getContext('2d');
  g.fillStyle = color; g.strokeStyle = '#fff'; g.lineWidth = 4;
  g.beginPath(); g.arc(26, 26, 21, 0, Math.PI * 2); g.fill(); g.stroke();
  g.fillStyle = '#fff';
  g.beginPath(); g.moveTo(25, 12); g.lineTo(25, 32); g.lineTo(14, 32); g.closePath(); g.fill();
  g.beginPath(); g.moveTo(28, 15); g.lineTo(28, 32); g.lineTo(37, 32); g.closePath(); g.fill();
  g.beginPath(); g.moveTo(12, 35); g.lineTo(40, 35); g.lineTo(36, 40); g.lineTo(16, 40); g.closePath(); g.fill();
  return g.getImageData(0, 0, s, s);
}


/** Giriş / kayıt formu: hem Hesap sayfasında hem açılış ekranında kullanılır */
export function renderAuthForm(root, acc, ui) {
  const { toast, rerender } = ui;
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const field = (label, type, name, auto, ph = '') => {
    const w = el('label', 'acc-field');
    w.append(el('span', null, label));
    const i = el('input'); i.type = type; i.name = name; i.autocomplete = auto; i.placeholder = ph; i.required = true;
    w.append(i);
    return [w, i];
  };
  const mode = acc._mode || 'in';
  const seg = el('div', 'segmented acc-seg');
  for (const [k, lbl] of [['in', t('Giriş yap')], ['up', t('Kayıt ol')]]) {
    const b = el('button', k === mode ? 'on' : '', lbl); b.type = 'button';
    b.onclick = () => { acc._mode = k; rerender(); };
    seg.append(b);
  }
  root.append(seg);
  // Gerçek <form>: tarayıcı/telefon parola yöneticisi parolayı kaydetmeyi önerebilsin
  const form = el('form', 'acc-formwrap');
  form.method = 'post'; form.action = '#';
  const box = el('div', 'list acc-form');
  let name, boat;
  if (mode === 'up') {
    const [fn, n] = field(t('Ad soyad'), 'text', 'name', 'name'); name = n;
    const [fb, b] = field(t('Tekne adı'), 'text', 'boat', 'off'); boat = b;
    box.append(fn, fb);
  }
  const [fe, email] = field(t('E-posta'), 'email', 'email', 'username');
  const [fp, pass] = field(t('Şifre'), 'password', 'password', mode === 'up' ? 'new-password' : 'current-password', t('En az 6 karakter'));
  pass.minLength = 6;
  box.append(fe, fp);
  form.append(box);
  const rem = el('label', 'acc-remember');
  const cb = el('input'); cb.type = 'checkbox'; cb.checked = acc.remember;
  rem.append(cb, el('span', null, t('Beni hatırla (otomatik giriş)')));
  form.append(rem);
  const go = el('button', 'acc-primary', mode === 'up' ? t('Kayıt ol') : t('Giriş yap')); go.type = 'submit';
  form.append(go);
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    go.disabled = true;
    try {
      acc.setRemember(cb.checked);
      if (mode === 'up') {
        if (!name.value.trim() || !boat.value.trim()) throw new Error(t('Ad soyad ve tekne adı gerekli'));
        const r = await acc.signUp(email.value.trim(), pass.value, name.value.trim(), boat.value.trim());
        if (r.needsConfirm) { acc._mode = 'in'; rerender(); }
        toast(r.needsConfirm ? t('Kayıt alındı. E-postana gelen bağlantıyla hesabını onayla, sonra giriş yap.') : t('Hoş geldin!'), 6000);
      } else {
        await acc.signIn(email.value.trim(), pass.value);
        toast(t('Giriş yapıldı'));
      }
    } catch (err) {
      const m = err.message || String(err);
      toast(/Invalid login/i.test(m) ? t('E-posta veya şifre hatalı') : /not confirmed/i.test(m) ? t('E-posta adresin henüz onaylanmadı') : /fetch/i.test(m) ? t('Sunucuya ulaşılamadı, internet bağlantını kontrol et') : m, 5000);
    } finally { go.disabled = false; }
  };
  root.append(form);
  if (mode === 'in') {
    const fg = el('button', 'acc-link', t('Şifremi unuttum')); fg.type = 'button';
    fg.onclick = async () => {
      try {
        if (!email.value.trim()) throw new Error(t('Önce e-posta adresini yaz'));
        await acc.resetPassword(email.value.trim());
        toast(t('Şifre sıfırlama bağlantısı gönderildi'), 4000);
      } catch (err) { toast(err.message, 4000); }
    };
    root.append(fg);
  }
  root.append(el('p', 'lead acc-note', t('Konumun yalnızca sen paylaşımı açarsan ve yalnızca aynı gruptaki üyelere görünür.')));
}

/** Açılış ekranı: giriş yapılmadan uygulama kullanılamaz */
export function mountAuthGate(acc, ui) {
  if (!acc.configured) return;
  const gate = document.createElement('div');
  gate.className = 'auth-gate';
  gate.setAttribute('role', 'dialog');
  gate.setAttribute('aria-modal', 'true');
  const card = document.createElement('div');
  card.className = 'auth-card';
  gate.append(card);
  const render = () => {
    card.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'auth-head';
    head.innerHTML = '<span class="logo"></span><div><div class="auth-title">HYDRON</div><div class="auth-sub">NAVIGATION</div></div>';
    card.append(head);
    const intro = document.createElement('p');
    intro.className = 'auth-intro';
    intro.textContent = t('Devam etmek için giriş yap ya da ücretsiz hesap oluştur.');
    card.append(intro);
    renderAuthForm(card, acc, { ...ui, rerender: render });
  };
  const show = (on) => {
    if (on && !gate.isConnected) { render(); document.body.append(gate); }
    if (!on && gate.isConnected) gate.remove();
  };
  acc.ready.then(() => show(!acc.user));
  const prev = acc.onAuth;
  acc.onAuth = (signedIn) => { prev?.(signedIn); acc.ready.then(() => show(!signedIn)); };
}

/* ---------- Hesap sayfası (Ayarlar → Hesap) ---------- */
export function renderAccountSheet(root, acc, ui) {
  const { h, toast, switchRow, rerender } = ui;
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const field = (label, type, value = '', ph = '') => {
    const w = el('label', 'acc-field');
    w.append(el('span', null, label));
    const i = el('input'); i.type = type; i.value = value; i.placeholder = ph;
    if (type === 'email') i.autocomplete = 'email';
    if (type === 'password') i.autocomplete = 'current-password';
    w.append(i);
    return [w, i];
  };
  const busy = async (btn, fn) => {
    btn.disabled = true;
    try { await fn(); } catch (err) { toast(err.message || String(err), 4000); } finally { btn.disabled = false; }
  };

  root.append(h(`<h2>${t('Hesap')}</h2>`));
  if (!acc.configured) {
    root.append(el('p', 'lead', t('Üyelik henüz yapılandırılmadı. Supabase projesi bağlanınca burada kayıt ve giriş açılacak.')));
    return;
  }

  if (!acc.user) {
    renderAuthForm(root, acc, ui);
    return;
  }

  // Profil
  const p = acc.profile || {};
  root.append(el('div', 'list-title', t('Profil')));
  const prof = el('div', 'list acc-form');
  const [fn, name] = field(t('Ad soyad'), 'text', p.full_name);
  const [fb, boat] = field(t('Tekne adı'), 'text', p.boat_name);
  const [ft, type] = field(t('Tekne tipi'), 'text', p.boat_type, t('ör. Yelkenli 38 ft'));
  prof.append(fn, fb, ft);
  const save = el('button', 'row-btn', t('Profili kaydet')); save.type = 'button';
  const saveRow = el('div', 'row'); saveRow.append(save);
  save.onclick = () => busy(save, async () => { await acc.saveProfile({ full_name: name.value.trim(), boat_name: boat.value.trim(), boat_type: type.value.trim() }); toast(t('Profil kaydedildi')); });
  prof.append(saveRow);
  root.append(prof);
  root.append(el('p', 'acc-note', acc.user.email));

  // Paylaşım
  root.append(el('div', 'list-title', t('Konum paylaşımı')));
  const sh = el('div', 'list');
  sh.append(switchRow('<svg viewBox="0 0 24 24"><circle cx="12" cy="10" r="3"/><path d="M12 21s-7-6-7-11a7 7 0 0114 0c0 5-7 11-7 11z"/></svg>', '#0fa3b1',
    `${t('Konumumu gruplarımla paylaş')}<div class="muted">${t('Kapalıyken son konumun silinir')}</div>`, !!p.sharing, async (on) => {
      try { await acc.saveProfile({ sharing: on }); toast(on ? t('Konum paylaşımı açık') : t('Konum paylaşımı kapalı')); } catch (err) { toast(err.message, 4000); }
    }));
  root.append(sh);

  // Gruplar
  root.append(el('div', 'list-title', t('Gruplar')));
  const gl = el('div', 'list');
  if (!acc.groups.length) gl.append(el('div', 'row muted', t('Henüz bir grupta değilsin')));
  for (const g of acc.groups) {
    const r = el('div', 'row acc-group');
    const info = el('div', 'grow');
    info.append(el('div', 'acc-gname', g.name));
    info.append(el('div', 'muted', g.members.map((m) => m.boat_name || m.full_name || '?').join(', ')));
    const code = el('button', 'acc-code', g.invite_code); code.type = 'button';
    code.title = t('Davet kodunu kopyala');
    code.onclick = async () => { try { await navigator.clipboard.writeText(g.invite_code); toast(t('Davet kodu kopyalandı')); } catch { toast(g.invite_code); } };
    const leave = el('button', 'acc-leave', g.owner === acc.user.id ? t('Sil') : t('Ayrıl')); leave.type = 'button';
    leave.onclick = () => busy(leave, () => acc.leaveGroup(g.id));
    r.append(info, code, leave);
    gl.append(r);
  }
  root.append(gl);
  const actions = el('div', 'list acc-form');
  const [fg, gname] = field(t('Yeni grup adı'), 'text', '', t('ör. Marmara Filosu'));
  const create = el('button', 'row-btn', t('Grup kur')); create.type = 'button';
  create.onclick = () => busy(create, async () => { if (!gname.value.trim()) throw new Error(t('Grup adı gerekli')); await acc.createGroup(gname.value.trim()); toast(t('Grup kuruldu. Davet kodunu arkadaşlarınla paylaş.'), 4000); });
  const cr = el('div', 'row'); cr.append(create);
  const [fj, jcode] = field(t('Davet kodu'), 'text', '', 'ABC123');
  jcode.style.textTransform = 'uppercase';
  const join = el('button', 'row-btn', t('Gruba katıl')); join.type = 'button';
  join.onclick = () => busy(join, async () => { await acc.joinGroup(jcode.value); toast(t('Gruba katıldın')); });
  const jr = el('div', 'row'); jr.append(join);
  actions.append(fg, cr, fj, jr);
  root.append(actions);

  const out = el('button', 'row-btn danger', t('Çıkış yap')); out.type = 'button';
  out.onclick = () => busy(out, () => acc.signOut());
  const ol = el('div', 'list'); const orow = el('div', 'row'); orow.append(out); ol.append(orow);
  root.append(ol);
}
