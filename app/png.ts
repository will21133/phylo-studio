import { createRequire } from 'node:module';
import { UserError } from '../core/util.ts';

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

/** width：输出宽度（像素） */
export function svgToPngBuffer(svg: string, width: number): Buffer {
  const R = load();
  const w = Math.max(16, Math.min(20000, Math.round(width)));
  const r = new R(svg, { fitTo: { mode: 'width', value: w }, background: '#ffffff', font: { loadSystemFonts: true, defaultFontFamily: 'Arial' } });
  return r.render().asPng();
}
