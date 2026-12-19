// Deniz seyri için temel coğrafi hesaplar
export const R_NM = 3440.065; // Dünya yarıçapı (deniz mili)
const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;

/** İki nokta arası büyük daire mesafesi (deniz mili). a, b = [lng, lat] */
export function distanceNm(a, b) {
  const [l1, p1] = [rad(a[0]), rad(a[1])];
  const [l2, p2] = [rad(b[0]), rad(b[1])];
  const h = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin((l2 - l1) / 2) ** 2;
  return 2 * R_NM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** a'dan b'ye ilk kerteriz (gerçek, 0-360°) */
export function bearing(a, b) {
  const [l1, p1] = [rad(a[0]), rad(a[1])];
  const [l2, p2] = [rad(b[0]), rad(b[1])];
  const y = Math.sin(l2 - l1) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(l2 - l1);
  return (deg(Math.atan2(y, x)) + 360) % 360;
}

/** Başlangıç noktası, kerteriz ve mesafeden (nm) hedef nokta */
export function destination(a, brg, distNm) {
  const d = distNm / R_NM, t = rad(brg);
  const [l1, p1] = [rad(a[0]), rad(a[1])];
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(t));
  const l2 = l1 + Math.atan2(Math.sin(t) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return [((deg(l2) + 540) % 360) - 180, deg(p2)];
}

/** Merkez ve yarıçap (metre) ile daire poligonu */
export function circle(center, radiusM, steps = 48) {
  const nm = radiusM / 1852;
  const ring = [];
  for (let i = 0; i <= steps; i++) ring.push(destination(center, (i * 360) / steps, nm));
  return { type: 'Feature', geometry: { type: 'Polygon', coordinates: [ring] }, properties: {} };
}

export const MS_TO_KN = 1.943844;
export const NM_TO_KM = 1.852;
