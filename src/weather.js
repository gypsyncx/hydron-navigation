/**
 * Deniz ve hava koşulları: Open-Meteo Marine (dalga, su sıcaklığı, akıntı) ve
 * Open-Meteo Forecast (rüzgâr). Kişisel/ticari olmayan kullanım için ücretsiz.
 */
const MARINE = 'https://marine-api.open-meteo.com/v1/marine';
const FORECAST = 'https://api.open-meteo.com/v1/forecast';
const KMH_TO_KN = 1 / 1.852;

const MARINE_VARS = 'wave_height,wave_direction,wave_period,sea_surface_temperature,ocean_current_velocity,ocean_current_direction';
const WIND_VARS = 'wind_speed_10m,wind_direction_10m,wind_gusts_10m';

async function getJSON(url, signal) {
  const res = await fetch(url, { signal });
  const j = await res.json().catch(() => null);
  if (!res.ok || !j || j.error) throw new Error(j?.reason || 'Hava/deniz verisi alınamadı');
  return j;
}

/** Bir ya da birden çok nokta için 48 saatlik saatlik veri. points: [[lng, lat], ...] */
export async function fetchConditions(points, signal) {
  const lat = points.map((p) => p[1].toFixed(4)).join(',');
  const lng = points.map((p) => p[0].toFixed(4)).join(',');
  const q = `latitude=${lat}&longitude=${lng}&forecast_days=3&timezone=auto`;
  const [marine, wind] = await Promise.allSettled([
    getJSON(`${MARINE}?${q}&hourly=${MARINE_VARS}`, signal),
    getJSON(`${FORECAST}?${q}&hourly=${WIND_VARS}&wind_speed_unit=kn`, signal),
  ]);
  if (marine.status === 'rejected' && wind.status === 'rejected') throw marine.reason;
  const m = marine.status === 'fulfilled' ? [].concat(marine.value) : [];
  const w = wind.status === 'fulfilled' ? [].concat(wind.value) : [];
  return points.map((p, i) => {
    const mh = m[i]?.hourly, wh = w[i]?.hourly;
    const time = (mh || wh)?.time || [];
    return {
      lngLat: p,
      time,
      utcOffset: (m[i] || w[i])?.utc_offset_seconds ?? 0,
      waveH: mh?.wave_height || [], waveDir: mh?.wave_direction || [], waveT: mh?.wave_period || [],
      sst: mh?.sea_surface_temperature || [],
      curV: (mh?.ocean_current_velocity || []).map((v) => (v == null ? null : v * KMH_TO_KN)),
      curDir: mh?.ocean_current_direction || [],
      windV: wh?.wind_speed_10m || [], windDir: wh?.wind_direction_10m || [], gust: wh?.wind_gusts_10m || [],
      marineOk: !!mh, windOk: !!wh,
    };
  });
}

/** "Şimdi + offset saat" için dizideki indeks */
export function hourIndex(c, offsetH = 0) {
  if (!c?.time?.length) return -1;
  // Open-Meteo saatleri yerel saat (timezone=auto) olarak döner
  const target = Date.now() + offsetH * 3600000 + c.utcOffset * 1000;
  const iso = new Date(target).toISOString().slice(0, 13); // YYYY-MM-DDTHH
  const i = c.time.findIndex((t) => t.slice(0, 13) === iso);
  return i;
}

import { LANG } from './i18n.js';
const DIRS = LANG === 'tr'
  ? ['K', 'KKD', 'KD', 'DKD', 'D', 'DGD', 'GD', 'GGD', 'G', 'GGB', 'GB', 'BGB', 'B', 'BKB', 'KB', 'KKB']
  : ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
export const compass = (deg) => (deg == null ? '--' : DIRS[Math.round(((deg % 360) + 360) % 360 / 22.5) % 16]);

/** Renk seviyeleri (yeşil → kırmızı) */
export function level(kind, v) {
  if (v == null) return 0;
  const t = { wind: [10, 17, 24], wave: [0.5, 1.25, 2.5], current: [0.5, 1, 2] }[kind];
  return v < t[0] ? 0 : v < t[1] ? 1 : v < t[2] ? 2 : 3;
}
export const LEVEL_COLORS = ['#34c759', '#ffcc00', '#ff9500', '#ff3b30'];
