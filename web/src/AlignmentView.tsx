import { useEffect, useRef, useState } from 'react';
import { api } from './api.ts';

const DNA_COLORS: Record<string, string> = { A: '#7BC67E', C: '#76A9F5', G: '#F5B862', T: '#F08080', U: '#F08080' };
const AA_GROUP: Record<string, string> = {};
for (const c of 'AVLIMFWC') AA_GROUP[c] = '#8FB3E8';
for (const c of 'KR') AA_GROUP[c] = '#F08080';
for (const c of 'DE') AA_GROUP[c] = '#C99BE0';
for (const c of 'STNQ') AA_GROUP[c] = '#7BC67E';
for (const c of 'G') AA_GROUP[c] = '#F5B862';
for (const c of 'P') AA_GROUP[c] = '#E8D36B';
for (const c of 'HY') AA_GROUP[c] = '#6CC6C6';

const CW = 11;
const RH = 17;
const NAME_W = 200;
const HEAD = 20;

/** 比对查看器：用画布只绘制看得见的部分，上万条序列也不卡。 */
export function AlignmentView({ projectId, version, dots = false }: { projectId: string; version: number; dots?: boolean }) {
  const [data, setData] = useState<{ rows: { name: string; seq: string }[]; type: 'dna' | 'protein' } | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [scroll, setScroll] = useState({ x: 0, y: 0 });
  const [size, setSize] = useState({ w: 800, h: 360 });

  useEffect(() => {
    api.sequences(projectId).then((r) => r.alignment && setData({ rows: r.alignment, type: r.type ?? 'dna' }));
  }, [projectId, version]);

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [!!data]);

  useEffect(() => {
    const c = canvas.current;
    if (!c || !data) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = size.w * dpr;
    c.height = size.h * dpr;
    c.style.width = size.w + 'px';
    c.style.height = size.h + 'px';
    const ctx = c.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, size.w, size.h);
    const L = data.rows[0]?.seq.length ?? 0;
    const firstCol = Math.floor(scroll.x / CW);
    const lastCol = Math.min(L - 1, firstCol + Math.ceil((size.w - NAME_W) / CW) + 1);
    const firstRow = Math.floor(scroll.y / RH);
    const lastRow = Math.min(data.rows.length - 1, firstRow + Math.ceil((size.h - HEAD) / RH) + 1);
    const colors = data.type === 'dna' ? DNA_COLORS : AA_GROUP;
    ctx.font = '12px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const ref = data.rows[0]?.seq ?? '';
    for (let r = firstRow; r <= lastRow; r++) {
      const y = HEAD + r * RH - scroll.y;
      const seq = data.rows[r].seq;
      for (let j = firstCol; j <= lastCol; j++) {
        const x = NAME_W + j * CW - scroll.x;
        const same = dots && r > 0 && seq[j] === ref[j] && seq[j] !== '-';
        const ch = same ? '.' : seq[j];
        const col = same ? undefined : colors[ch];
        if (col) {
          ctx.fillStyle = col;
          ctx.fillRect(x, y, CW, RH);
        }
        if (CW >= 9) {
          ctx.fillStyle = ch === '-' || ch === '.' ? '#9aa0a6' : '#222';
          ctx.fillText(ch, x + CW / 2, y + RH / 2 + 1);
        }
      }
    }
    // 位置标尺
    ctx.fillStyle = '#f3f4f6';
    ctx.fillRect(0, 0, size.w, HEAD);
    ctx.fillStyle = '#888';
    ctx.font = '11px system-ui, sans-serif';
    for (let j = firstCol; j <= lastCol; j++) {
      if ((j + 1) % 10 === 0) ctx.fillText(String(j + 1), NAME_W + j * CW - scroll.x + CW / 2, HEAD / 2);
    }
    // 名称列
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, NAME_W, size.h);
    ctx.strokeStyle = '#e5e5e5';
    ctx.beginPath();
    ctx.moveTo(NAME_W - 0.5, 0);
    ctx.lineTo(NAME_W - 0.5, size.h);
    ctx.stroke();
    ctx.textAlign = 'left';
    ctx.fillStyle = '#222';
    ctx.font = '12px system-ui, sans-serif';
    for (let r = firstRow; r <= lastRow; r++) {
      const y = HEAD + r * RH - scroll.y;
      if (y < HEAD - RH) continue;
      let name = data.rows[r].name;
      while (name.length > 1 && ctx.measureText(name).width > NAME_W - 12) name = name.slice(0, -1);
      if (name !== data.rows[r].name) name = name.slice(0, -1) + '…';
      ctx.fillText(name, 6, y + RH / 2 + 1);
    }
    ctx.fillStyle = '#f3f4f6';
    ctx.fillRect(0, 0, NAME_W, HEAD);
  }, [data, scroll, size, dots]);

  if (!data) return <div className="muted">加载比对…</div>;
  const L = data.rows[0]?.seq.length ?? 0;
  return (
    <div
      ref={wrap}
      className="aln-wrap"
      onScroll={(e) => setScroll({ x: e.currentTarget.scrollLeft, y: e.currentTarget.scrollTop })}
    >
      <canvas ref={canvas} className="aln-canvas" />
      <div style={{ width: NAME_W + L * CW, height: HEAD + data.rows.length * RH, marginTop: -size.h }} />
    </div>
  );
}
