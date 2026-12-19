import { distanceNm, bearing, destination, MS_TO_KN } from './geo.js';

/**
 * GPS kaynağı: gerçek cihaz konumu ya da masada deneme için simülasyon.
 * onFix({ lngLat, accuracy, sog (kn), cog (°), time })
 */
export class GpsSource {
  constructor(onFix, onError) {
    this.onFix = onFix;
    this.onError = onError;
    this.watchId = null;
    this.simTimer = null;
    this.last = null;
    this.cogSmooth = null;
  }

  get active() { return this.watchId !== null || this.simTimer !== null; }

  start() {
    this.stop();
    if (!('geolocation' in navigator)) return this.onError('Bu cihaz konum servisini desteklemiyor.');
    this.watchId = navigator.geolocation.watchPosition(
      (p) => this._handle([p.coords.longitude, p.coords.latitude], p.coords.accuracy, p.coords.speed, p.coords.heading, p.timestamp),
      (e) => {
        const msg = { 1: 'Konum izni verilmedi. Tarayıcı ayarlarından izin verin.', 2: 'Konum alınamıyor (GPS sinyali yok).', 3: 'Konum zaman aşımına uğradı, tekrar deneniyor…' }[e.code] || e.message;
        if (e.code === 1 || !this.last) this.onError(msg, e.code); // geçici sinyal kayıplarında sessiz kal
        if (e.code === 1) this.stop();
      },
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 }
    );
  }

  /** Simülasyon: verilen noktadan, verilen hız ve rotada seyreden sanal tekne */
  startSim(from, sogKn = 6.5, cog = 135) {
    this.stop();
    let pos = from, c = cog, t = Date.now();
    const tick = () => {
      const now = Date.now();
      const dt = (now - t) / 3600000; t = now;
      const target = this.simSteer?.();
      if (target != null) {
        // Hedef waypoint'e doğru dümen kır (saniyede en fazla 8°)
        const diff = ((target - c + 540) % 360) - 180;
        c = (c + Math.max(-8, Math.min(8, diff)) + (Math.random() - 0.5) * 1.5 + 360) % 360;
      } else {
        c = (c + (Math.random() - 0.45) * 3 + 360) % 360; // hafif rota sapması
      }
      pos = destination(pos, c, sogKn * dt);
      this._handle(pos, 4 + Math.random() * 3, (sogKn + (Math.random() - 0.5) * 0.4) / MS_TO_KN, c, now);
    };
    tick();
    this.simTimer = setInterval(tick, 1000);
  }

  stop() {
    if (this.watchId !== null) navigator.geolocation.clearWatch(this.watchId);
    if (this.simTimer !== null) clearInterval(this.simTimer);
    this.watchId = this.simTimer = null;
    this.last = null;
    this.cogSmooth = null;
  }

  _handle(lngLat, accuracy, speedMs, heading, time) {
    let sog = speedMs != null && !Number.isNaN(speedMs) ? speedMs * MS_TO_KN : null;
    let cog = heading != null && !Number.isNaN(heading) ? heading : null;

    // Cihaz hız/yön vermiyorsa ardışık konumlardan hesapla
    if (this.last) {
      const dtH = (time - this.last.time) / 3600000;
      const d = distanceNm(this.last.lngLat, lngLat);
      if (sog === null && dtH > 0) sog = d / dtH;
      if (cog === null && d * 1852 > Math.max(3, accuracy / 2)) cog = bearing(this.last.lngLat, lngLat);
    }
    // Rota yönünü yumuşat (titremeyi azaltır)
    if (cog !== null) {
      if (this.cogSmooth === null) this.cogSmooth = cog;
      else {
        const diff = ((cog - this.cogSmooth + 540) % 360) - 180;
        this.cogSmooth = (this.cogSmooth + diff * 0.35 + 360) % 360;
      }
    }
    // Durgunken (0.3 kn altı) rota yönü anlamsız
    const moving = sog !== null && sog > 0.3;
    this.last = { lngLat, time };
    this.onFix({ lngLat, accuracy, sog: sog ?? 0, cog: moving ? this.cogSmooth : null, time });
  }
}
