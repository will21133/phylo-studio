/** PNG 元数据：写入 pHYs（物理像素密度），让排版软件按指定 dpi 识别图片尺寸。浏览器和服务端共用。 */

const SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

let CRC_TABLE: Uint32Array | null = null;
export function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const u32 = (b: Uint8Array, o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
function put32(b: Uint8Array, o: number, v: number) {
  b[o] = (v >>> 24) & 0xff;
  b[o + 1] = (v >>> 16) & 0xff;
  b[o + 2] = (v >>> 8) & 0xff;
  b[o + 3] = v & 0xff;
}

/** dpi → 每米像素数（PNG pHYs 的单位） */
export const dpiToPpm = (dpi: number) => Math.round(dpi / 0.0254);

/**
 * 返回写入了 pHYs 的 PNG（放在 IHDR 之后；已有的 pHYs 会被替换）。
 * 输入不是 PNG 时原样返回。
 */
export function setPngDpi(png: Uint8Array, dpi: number): Uint8Array {
  if (!(dpi > 0) || png.length < 33 || SIG.some((v, i) => png[i] !== v)) return png;
  const ppm = dpiToPpm(dpi);
  const chunk = new Uint8Array(21);
  put32(chunk, 0, 9);
  chunk.set([0x70, 0x48, 0x59, 0x73], 4); // "pHYs"
  put32(chunk, 8, ppm);
  put32(chunk, 12, ppm);
  chunk[16] = 1; // 单位：米
  put32(chunk, 17, crc32(chunk, 4, 17));
  // 拆出所有块，去掉旧的 pHYs，在 IHDR 后插入新的
  const parts: Uint8Array[] = [png.subarray(0, 8)];
  let o = 8;
  let inserted = false;
  while (o + 12 <= png.length) {
    const len = u32(png, o);
    const end = o + 12 + len;
    if (end > png.length) return png;
    const type = String.fromCharCode(png[o + 4], png[o + 5], png[o + 6], png[o + 7]);
    if (type !== 'pHYs') parts.push(png.subarray(o, end));
    if (type === 'IHDR' && !inserted) {
      parts.push(chunk);
      inserted = true;
    }
    o = end;
    if (type === 'IEND') break;
  }
  if (!inserted) return png;
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let k = 0;
  for (const p of parts) {
    out.set(p, k);
    k += p.length;
  }
  return out;
}

/** 读取 PNG 的 dpi（没有 pHYs 或单位不是米时返回 null） */
export function readPngDpi(png: Uint8Array): number | null {
  let o = 8;
  while (o + 12 <= png.length) {
    const len = u32(png, o);
    const type = String.fromCharCode(png[o + 4], png[o + 5], png[o + 6], png[o + 7]);
    if (type === 'pHYs' && len === 9 && png[o + 16] === 1) return Math.round(u32(png, o + 8) * 0.0254 * 100) / 100;
    if (type === 'IDAT' || type === 'IEND') return null;
    o += 12 + len;
  }
  return null;
}
