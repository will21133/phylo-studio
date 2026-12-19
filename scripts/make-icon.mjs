// 生成 1024×1024 的应用图标（PNG），不依赖任何图形库
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';

const N = 1024, SS = 3;
const px = new Uint8Array(N * N * 4);
const inRound = (x, y, x0, y0, x1, y1, r) => {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r), cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
};
// 树的线条（相对 1024 坐标），线宽 56
const W = 56;
const segs = [
  [250, 512, 400, 512], [400, 300, 400, 724],
  [400, 300, 560, 300], [400, 724, 560, 724],
  [560, 210, 560, 390], [560, 634, 560, 814],
  [560, 210, 780, 210], [560, 390, 780, 390], [560, 634, 780, 634], [560, 814, 780, 814],
];
const onLine = (x, y) => segs.some(([a, b, c, d]) => x >= Math.min(a, c) - W / 2 && x <= Math.max(a, c) + W / 2 && y >= Math.min(b, d) - W / 2 && y <= Math.max(b, d) + W / 2);
for (let y = 0; y < N; y++) {
  for (let x = 0; x < N; x++) {
    let bg = 0, fg = 0;
    for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
      const X = x + (sx + 0.5) / SS, Y = y + (sy + 0.5) / SS;
      if (inRound(X, Y, 100, 100, 924, 924, 185)) { bg++; if (onLine(X, Y)) fg++; }
    }
    const k = SS * SS, a = bg / k, f = bg ? fg / bg : 0;
    // 背景：上浅下深的蓝色渐变
    const t = y / N;
    const r0 = 59 + (29 - 59) * t, g0 = 130 + (78 - 130) * t, b0 = 246 + (216 - 246) * t;
    const i = (y * N + x) * 4;
    px[i] = Math.round(r0 * (1 - f) + 255 * f);
    px[i + 1] = Math.round(g0 * (1 - f) + 255 * f);
    px[i + 2] = Math.round(b0 * (1 - f) + 255 * f);
    px[i + 3] = Math.round(a * 255);
  }
}
const crc = (buf) => { let c, t = []; for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } let r = 0xffffffff; for (const b of buf) r = t[(r ^ b) & 0xff] ^ (r >>> 8); return (r ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
const raw = Buffer.alloc(N * (N * 4 + 1));
for (let y = 0; y < N; y++) { raw[y * (N * 4 + 1)] = 0; Buffer.from(px.buffer, y * N * 4, N * 4).copy(raw, y * (N * 4 + 1) + 1); }
const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(N, 0); ihdr.writeUInt32BE(N, 4); ihdr[8] = 8; ihdr[9] = 6;
writeFileSync(process.argv[2] ?? 'icon.png', Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
