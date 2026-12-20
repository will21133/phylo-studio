import { createRequire } from 'node:module';
import { UserError } from '../core/util.ts';
import { setPngDpi } from '../core/pngmeta.ts';

/** 在服务端把 SVG 转成 PNG（供 MCP 导出和预览使用；界面里的 PNG 由浏览器生成）。 */
let Resvg: any = null;
function load() {
  if (Resvg) return Resvg;
  try {
    Resvg = createRequire(import.meta.url)('@resvg/resvg-js').Resvg;
  } catch {
    throw new UserError('这台电脑上无法生成 PNG（缺少渲染组件）。请改为导出 .svg。');
  }
  return Resvg;
}

/** width：输出宽度（像素）；dpi：写入 PNG 的分辨率信息（pHYs），不给时不写 */
export function svgToPngBuffer(svg: string, width: number, dpi?: number): Buffer {
  const R = load();
  const w = Math.max(16, Math.min(20000, Math.round(width)));
  const r = new R(svg, { fitTo: { mode: 'width', value: w }, background: '#ffffff', font: { loadSystemFonts: true, defaultFontFamily: 'Arial' } });
  const png: Buffer = r.render().asPng();
  if (!dpi) return png;
  // 宽度超出上限被截断时按实际像素换算，保证打印尺寸不变
  const out = setPngDpi(png, width > 0 ? (dpi * w) / width : dpi);
  return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
}
