import { fromArrayBuffer } from 'geotiff';

/**
 * Otomatik rota: EMODnet batimetri ızgarası üzerinde, kara ve sığlıklardan
 * kaçınan en kısa yolu (A*) bulur ve az sayıda waypoint'e indirger.
 *
 * Veri: EMODnet Bathymetry DTM (~115 m, Avrupa denizleri, Türkiye kıyıları dahil).
 * Değerler metre; deniz negatif, kara pozitif.
 */
const WCS = 'https://ows.emodnet-bathymetry.eu/wcs';
const NATIVE = 1 / 960;      // EMODnet çözünürlüğü (derece)
const MAX_CELLS = 700;       // bir kenarda en fazla hücre (performans)
const BUFFER = 2;            // engellere en az kaç hücre mesafe tercih edilsin

export async function fetchDepthGrid(bbox, signal) {
  const [w, s, e, n] = bbox;
  const cells = Math.max(e - w, n - s) / NATIVE;
  const scale = cells > MAX_CELLS ? MAX_CELLS / cells : 1;
  const url = `${WCS}?SERVICE=WCS&VERSION=2.0.1&REQUEST=GetCoverage&CoverageId=emodnet__mean` +
    `&SUBSET=Lat(${s.toFixed(6)},${n.toFixed(6)})&SUBSET=Long(${w.toFixed(6)},${e.toFixed(6)})` +
    `&FORMAT=image%2Ftiff${scale < 1 ? `&SCALEFACTOR=${scale.toFixed(4)}` : ''}`;
  let res;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(url, { signal });
      if (res.ok || attempt >= 2) break;
    } catch (err) {
      if (err.name === 'AbortError' || attempt >= 2) throw err.name === 'AbortError' ? err : new Error('Derinlik sunucusuna ulaşılamadı, internet bağlantını kontrol edip tekrar dene');
    }
    await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
  }
  if (!res.ok) throw new Error('Derinlik verisi alınamadı, biraz sonra tekrar dene');
  const type = res.headers.get('content-type') || '';
  if (!type.includes('tiff')) throw new Error('Bu bölge için derinlik verisi yok (EMODnet yalnızca Avrupa denizlerini kapsar)');
  const tiff = await fromArrayBuffer(await res.arrayBuffer());
  const img = await tiff.getImage();
  const [data] = await img.readRasters();
  const [bw, bs, be, bn] = img.getBoundingBox();
  return { data, width: img.getWidth(), height: img.getHeight(), west: bw, south: bs, east: be, north: bn };
}

/** Min-heap (A* açık liste) */
class Heap {
  constructor() { this.k = []; this.v = []; }
  get size() { return this.k.length; }
  push(key, val) {
    const k = this.k, v = this.v;
    let i = k.length; k.push(key); v.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p]; v[i] = v[p]; i = p;
    }
    k[i] = key; v[i] = val;
  }
  pop() {
    const k = this.k, v = this.v, top = v[0];
    const lk = k.pop(), lv = v.pop();
    if (k.length) {
      let i = 0;
      const n = k.length;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && k[c + 1] < k[c]) c++;
        if (k[c] >= lk) break;
        k[i] = k[c]; v[i] = v[c]; i = c;
      }
      k[i] = lk; v[i] = lv;
    }
    return top;
  }
}

/**
 * grid: fetchDepthGrid sonucu; minDepth: geçilebilir en az derinlik (m, pozitif)
 * start/end: [lng, lat]. Dönüş: { points, minDepthOnRoute } ya da hata fırlatır.
 */
export function findRoute(grid, start, end, minDepth, water = null) {
  const { data, width: W, height: H, west, north, east, south } = grid;
  const dx = (east - west) / W, dy = (north - south) / H;
  const N = W * H;

  // Geçilebilirlik: derinlik >= minDepth (deniz değerleri negatif)
  const free = new Uint8Array(N);
  for (let i = 0; i < N; i++) { const v = data[i]; free[i] = !Number.isNaN(v) && v <= -minDepth ? 1 : 0; }
  const rescued = new Uint8Array(N); // derinliği belirsiz ama harita ile su olduğu doğrulanan hücreler

  // Haritanın kıyı çizgileri: su poligonu dışında kalan her hücre kara sayılır.
  // Derinlik verisi küçük adaları kaçırabildiği için ikinci, daha hassas bir kontrol.
  if (water) {
    const mask = rasterizeWater(water, grid);
    const depthOk = free.slice();
    for (let i = 0; i < N; i++) {
      if (mask[i] === 0) { free[i] = 0; continue; }           // kıyı çizgisine göre kara
      if (depthOk[i] || mask[i] !== 2) continue;
      // Dar boğazlar (ör. İstanbul Boğazı): ~115 m'lik derinlik hücresi kıyıyla ortalanıp
      // sığ görünebilir. Harita burayı tamamen su gösteriyor ve komşusu yeterince derinse geçilebilir say.
      const x = i % W, y = (i / W) | 0;
      for (let oy = -1; oy <= 1 && !free[i]; oy++) for (let ox = -1; ox <= 1; ox++) {
        const nx = x + ox, ny = y + oy;
        if (nx >= 0 && ny >= 0 && nx < W && ny < H && depthOk[ny * W + nx]) { free[i] = 1; rescued[i] = 1; break; }
      }
    }
  }

  // Engellere yakınlık (BFS ile hücre mesafesi, BUFFER'a kadar)
  const near = new Uint8Array(N).fill(255);
  let q = [];
  for (let i = 0; i < N; i++) if (!free[i]) { near[i] = 0; q.push(i); }
  for (let d = 1; d <= BUFFER && q.length; d++) {
    const nq = [];
    for (const i of q) {
      const x = i % W, y = (i / W) | 0;
      for (let oy = -1; oy <= 1; oy++) for (let ox = -1; ox <= 1; ox++) {
        const nx = x + ox, ny = y + oy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const j = ny * W + nx;
        if (near[j] > d) { near[j] = d; nq.push(j); }
      }
    }
    q = nq;
  }

  const toCell = ([lng, lat]) => {
    const x = Math.min(W - 1, Math.max(0, Math.floor((lng - west) / dx)));
    const y = Math.min(H - 1, Math.max(0, Math.floor((north - lat) / dy)));
    return y * W + x;
  };
  const toLngLat = (i) => [west + ((i % W) + 0.5) * dx, north - (((i / W) | 0) + 0.5) * dy];

  // Başlangıç/varış karada ya da sığdaysa en yakın uygun hücreye kaydır (marina, rıhtım vb.)
  const snap = (i) => {
    if (free[i]) return i;
    const seen = new Set([i]);
    let fr = [i];
    for (let r = 0; r < 60 && fr.length; r++) {
      const nf = [];
      for (const c of fr) {
        const x = c % W, y = (c / W) | 0;
        for (const [ox, oy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
          const nx = x + ox, ny = y + oy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const j = ny * W + nx;
          if (seen.has(j)) continue;
          if (free[j]) return j;
          seen.add(j); nf.push(j);
        }
      }
      fr = nf;
    }
    return -1;
  };
  const s0 = snap(toCell(start)), e0 = snap(toCell(end));
  if (s0 < 0) throw new Error('Başlangıç noktası yakınında yeterli derinlik yok');
  if (e0 < 0) throw new Error('Varış noktası yakınında yeterli derinlik yok');

  // Hücre boyutları (deniz mili), enleme göre
  const midLat = (north + south) / 2;
  const cx = dx * 60 * Math.cos((midLat * Math.PI) / 180), cy = dy * 60;
  const ex = e0 % W, ey = (e0 / W) | 0;
  const hfun = (i) => Math.hypot(((i % W) - ex) * cx, (((i / W) | 0) - ey) * cy);

  // 16 yönlü komşuluk: daha düz, daha kısa yollar
  const moves = [];
  for (const [ox, oy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1],
    [2, 1], [2, -1], [-2, 1], [-2, -1], [1, 2], [1, -2], [-1, 2], [-1, -2]]) {
    moves.push([ox, oy, Math.hypot(ox * cx, oy * cy)]);
  }

  const g = new Float32Array(N).fill(Infinity);
  const from = new Int32Array(N).fill(-1);
  const closed = new Uint8Array(N);
  const heap = new Heap();
  g[s0] = 0;
  heap.push(hfun(s0), s0);
  let found = false;
  while (heap.size) {
    const i = heap.pop();
    if (closed[i]) continue;
    if (i === e0) { found = true; break; }
    closed[i] = 1;
    const x = i % W, y = (i / W) | 0;
    for (const [ox, oy, cost] of moves) {
      const nx = x + ox, ny = y + oy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const j = ny * W + nx;
      if (!free[j] || closed[j]) continue;
      // Uzun hamlede aradaki hücreler de açık olmalı (köşe kesmesin)
      if ((Math.abs(ox) === 2 || Math.abs(oy) === 2) && !free[(y + Math.sign(oy) * (Math.abs(oy) === 2 ? 1 : 0)) * W + x + Math.sign(ox) * (Math.abs(ox) === 2 ? 1 : 0)]) continue;
      if (Math.abs(ox) === 1 && Math.abs(oy) === 1 && !free[y * W + nx] && !free[ny * W + x]) continue; // iki yan da kapalıysa köşeden geçme
      const penalty = near[j] <= BUFFER ? 1 + (BUFFER + 1 - near[j]) * 0.6 : 1; // kıyıya yakın hücreler pahalı
      const ng = g[i] + cost * penalty;
      if (ng < g[j]) { g[j] = ng; from[j] = i; heap.push(ng + hfun(j), j); }
    }
  }
  if (!found) throw new Error('Engellerden kaçınan bir yol bulunamadı (alan dışında ya da sığ)');

  const path = [];
  for (let i = e0; i !== -1; i = from[i]) path.push(i);
  path.reverse();

  // Görüş hattı ile sadeleştirme: doğrudan gidilebilen noktaları atla
  const clear = (a, b, strict) => {
    let x0 = a % W, y0 = (a / W) | 0;
    const x1 = b % W, y1 = (b / W) | 0;
    const sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
    const ddx = Math.abs(x1 - x0), ddy = -Math.abs(y1 - y0);
    let err = ddx + ddy;
    for (;;) {
      const c = y0 * W + x0;
      if (!free[c] || (strict && near[c] < 2 && c !== a && c !== b)) return false;
      if (x0 === x1 && y0 === y1) return true;
      const e2 = 2 * err;
      if (e2 >= ddy) { err += ddy; x0 += sx; }
      if (e2 <= ddx) { err += ddx; y0 += sy; }
    }
  };
  const simple = [path[0]];
  let k = 0;
  while (k < path.length - 1) {
    let best = k + 1;
    for (let j = path.length - 1; j > k + 1; j--) {
      if (clear(path[k], path[j], true)) { best = j; break; }
    }
    simple.push(path[best]);
    k = best;
  }

  // Çok kısa ara bacakları birleştir (kıyı yakınındaki gereksiz kırılmalar)
  const cellNm = (a, b) => Math.hypot(((a % W) - (b % W)) * cx, (((a / W) | 0) - ((b / W) | 0)) * cy);
  for (let changed = true; changed;) {
    changed = false;
    for (let i = 1; i < simple.length - 1; i++) {
      const short = cellNm(simple[i - 1], simple[i]) < 0.12 || cellNm(simple[i], simple[i + 1]) < 0.12;
      if (short && clear(simple[i - 1], simple[i + 1], false)) { simple.splice(i, 1); changed = true; break; }
    }
  }

  // Rota üzerindeki en sığ nokta
  let minOnRoute = Infinity;
  for (const i of path) if (!rescued[i]) minOnRoute = Math.min(minOnRoute, -data[i]);

  const pts = simple.map(toLngLat);
  // Nokta zaten uygun sudaysa kullanıcının tam konumunu koru; karadaysa en yakın uygun suya taşınmış hali kalır
  const startMoved = s0 !== toCell(start), endMoved = e0 !== toCell(end);
  if (!startMoved) pts[0] = start;
  if (!endMoved) pts[pts.length - 1] = end;
  return { points: pts.map(([a, b]) => [+a.toFixed(6), +b.toFixed(6)]), minDepth: minOnRoute, startMoved, endMoved };
}

/**
 * Su poligonlarını (GeoJSON) ızgaraya çizer. Hücre ancak büyük ölçüde suysa "su" sayılır;
 * böylece küçük adalar ve kıyı şeridi de engel olarak kalır.
 */
function rasterizeWater(features, grid) {
  const { width: W, height: H, west, north, east, south } = grid;
  const S = 3; // hücre başına 3x3 örnek: ince adalar kaybolmasın
  const cw = W * S, ch = H * S;
  const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(cw, ch) : Object.assign(document.createElement('canvas'), { width: cw, height: ch });
  const ctx = canvas.getContext('2d');
  const sx = cw / (east - west), sy = ch / (north - south);
  ctx.fillStyle = '#000';
  for (const f of features) {
    const g = f.geometry;
    if (!g) continue;
    const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
    for (const poly of polys) {
      ctx.beginPath();
      for (const ring of poly) {
        ring.forEach(([x, y], k) => {
          const px = (x - west) * sx, py = (north - y) * sy;
          k ? ctx.lineTo(px, py) : ctx.moveTo(px, py);
        });
        ctx.closePath();
      }
      ctx.fill('evenodd');
    }
  }
  const img = ctx.getImageData(0, 0, cw, ch).data;
  const mask = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let water = 0;
    for (let oy = 0; oy < S; oy++) for (let ox = 0; ox < S; ox++) {
      if (img[((y * S + oy) * cw + x * S + ox) * 4 + 3] > 127) water++;
    }
    // 2 = tamamen su, 1 = çoğunluğu su (dar kanallar kaybolmasın), 0 = kara
    mask[y * W + x] = water === S * S ? 2 : water >= 5 ? 1 : 0;
  }
  return mask;
}

/** Başlangıç ve varış için uygun bir arama alanı (bbox) */
export function searchBox(a, b) {
  const w = Math.min(a[0], b[0]), e = Math.max(a[0], b[0]);
  const s = Math.min(a[1], b[1]), n = Math.max(a[1], b[1]);
  const pad = Math.max(0.04, Math.max(e - w, n - s) * 0.35);
  return [w - pad, s - pad, e + pad, n + pad];
}

export async function autoRoute(start, end, minDepth, signal, getWater = null) {
  const span = Math.max(Math.abs(start[0] - end[0]), Math.abs(start[1] - end[1]));
  if (span > 4) throw new Error('Otomatik rota şimdilik en fazla ~200 nm mesafe için çalışıyor');
  const box = searchBox(start, end);
  const [grid, water] = await Promise.all([fetchDepthGrid(box, signal), getWater ? getWater(box) : null]);
  return findRoute(grid, start, end, minDepth, water);
}
