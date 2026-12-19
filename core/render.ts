import { xmlEscape } from './util.ts';
import {
  parseNewick,
  rootAtMidpoint,
  rootWithOutgroup,
  ladderize,
  leafNames,
  type TNode,
} from './tree.ts';
import type { TreeStyle } from './style.ts';

/**
 * 树图渲染器：屏幕显示和导出用同一套代码，保证“所见即所得”。
 * 样式按“物种集合”匹配：用顺序无关的集合哈希，大树也很快。
 */

export interface RenderedNode {
  id: number;
  isLeaf: boolean;
  isRoot: boolean;
  name?: string;
  label: string;
  /** 该分支在 leafOrder 里的范围 [start, end]（含 end） */
  start: number;
  end: number;
  support?: number;
  collapsed: boolean;
  color?: string;
  length?: number;
}

export interface RenderResult {
  svg: string;
  width: number;
  height: number;
  nodes: RenderedNode[];
  /** 所有叶子按显示顺序（包括折叠起来看不见的） */
  leafOrder: string[];
  warnings: string[];
  rootNote: string;
}

export interface RenderOptions {
  interactive?: boolean;
  selectedId?: number | null;
  title?: string;
}

export const FONT_STACK = "Helvetica, Arial, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif";

// ---------- 集合哈希 ----------

function strHash(s: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  return h >>> 0;
}
type H = [number, number];
const nameHash = (n: string): H => [strHash(n, 0x811c9dc5), strHash(n, 0x2545f491)];
const xorH = (a: H, b: H): H => [(a[0] ^ b[0]) >>> 0, (a[1] ^ b[1]) >>> 0];
const hkey = (h: H) => h[0] + ':' + h[1];
function setHashOf(names: string[]): H {
  let h: H = [0, 0];
  for (const n of names) h = xorH(h, nameHash(n));
  return h;
}

/** 估算文字宽度（像素），用来计算画布大小和避免文字被截断 */
export function textWidth(s: string, fontSize: number): number {
  let w = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (c > 0x2e80) w += 1.0;
    else if (/[A-Z@MW]/.test(ch)) w += 0.68;
    else if (/[ijlI.,:;'|!]/.test(ch)) w += 0.3;
    else if (ch === ' ') w += 0.28;
    else w += 0.56;
  }
  return w * fontSize;
}

const fmt = (x: number) => (Math.round(x * 100) / 100).toString();

function niceScale(maxDepth: number): number {
  const target = maxDepth / 5;
  if (!(target > 0)) return 0;
  const p = Math.pow(10, Math.floor(Math.log10(target)));
  for (const m of [1, 2, 5, 10]) if (m * p >= target) return m * p;
  return 10 * p;
}

interface Work {
  t: TNode;
  id: number;
  parent: number;
  children: number[];
  isLeaf: boolean; // 显示为叶子（真叶子或折叠）
  realLeaf: boolean;
  collapsed: boolean;
  hash: H;
  start: number;
  end: number;
  depth: number; // 累计分支长度
  maxInner: number; // 折叠时：内部最远叶子的额外深度
  height: number; // 用于不按比例
  y: number; // 行号（可以是小数）
  color?: string;
  support?: number;
}

export function renderTree(
  newick: string,
  supports: Record<string, number>,
  style: TreeStyle,
  opts: RenderOptions = {},
): RenderResult {
  const warnings: string[] = [];
  let tree = parseNewick(newick);
  const allNames = leafNames(tree);
  const allSet = new Set(allNames);
  let rootNote = '';

  // ---- 定根 ----
  if (style.root.mode === 'outgroup') {
    const taxa = style.root.taxa.filter((t) => allSet.has(t));
    const missing = style.root.taxa.length - taxa.length;
    const r = taxa.length ? rootWithOutgroup(tree, taxa) : null;
    if (r) {
      tree = r;
      rootNote = `以 ${taxa.length === 1 ? '“' + taxa[0] + '”' : taxa.length + ' 个物种'} 为外类群定根`;
      if (missing) warnings.push(`外类群里有 ${missing} 个物种在当前树中不存在，已忽略。`);
    } else {
      tree = rootAtMidpoint(tree);
      rootNote = '中点定根';
      warnings.push(
        taxa.length
          ? '指定的外类群在这棵树里不是一个完整的分支，暂时改用中点定根。请重新选择外类群。'
          : '指定的外类群在这棵树里都不存在，暂时改用中点定根。',
      );
    }
  } else if (style.root.mode === 'midpoint') {
    tree = rootAtMidpoint(tree);
    rootNote = '中点定根';
  } else {
    rootNote = '按文件原样显示（未重新定根）';
  }
  if (style.ladderize !== 'none') ladderize(tree, style.ladderize);

  // ---- 样式查找表 ----
  const byHash = (rec: Record<string, string> | string[]) => {
    const m = new Map<string, string>();
    const entries = Array.isArray(rec) ? rec.map((k) => [k, '1'] as const) : Object.entries(rec);
    for (const [k, v] of entries) m.set(hkey(setHashOf(k.split('\n'))), v);
    return m;
  };
  const colorMap = byHash(style.colors);
  const collapsedMap = byHash(style.collapsed);
  const flippedMap = byHash(style.flipped);
  const cladeLabelMap = byHash(style.cladeLabels);
  const allHash = setHashOf(allNames);
  const supportMap = new Map<string, number>();
  for (const [k, v] of Object.entries(supports ?? {})) {
    const h = setHashOf(k.split('\n'));
    supportMap.set(hkey(h), v);
    supportMap.set(hkey(xorH(allHash, h)), v);
  }
  // 检查样式里的分组是否还存在
  const usedStyleKeys = new Set<string>();

  // ---- 构建工作节点（迭代，避免深树爆栈）----
  const W: Work[] = [];
  const leafOrder: string[] = [];
  const mk = (t: TNode, parent: number): number => {
    const id = W.length;
    W.push({
      t, id, parent, children: [], isLeaf: false, realLeaf: t.children.length === 0, collapsed: false,
      hash: [0, 0], start: 0, end: 0, depth: 0, maxInner: 0, height: 0, y: 0,
    });
    return id;
  };
  const rootId = mk(tree, -1);
  // 先序：计算深度、子节点顺序（翻转需要哈希，所以先后序算哈希）
  {
    // 后序计算哈希
    const order: number[] = [];
    const stack = [rootId];
    while (stack.length) {
      const id = stack.pop()!;
      order.push(id);
      for (const c of W[id].t.children) {
        const cid = mk(c, id);
        W[id].children.push(cid);
        stack.push(cid);
      }
    }
    for (let k = order.length - 1; k >= 0; k--) {
      const w = W[order[k]];
      if (w.realLeaf) w.hash = nameHash(w.t.name ?? '');
      else {
        let h: H = [0, 0];
        for (const c of w.children) h = xorH(h, W[c].hash);
        w.hash = h;
      }
      const hk = hkey(w.hash);
      if (flippedMap.has(hk) && !w.realLeaf) {
        w.children.reverse();
        usedStyleKeys.add('f' + hk);
      }
    }
  }
  // 先序遍历：分配叶子顺序、深度、折叠
  {
    const stack: { id: number; collapsedAbove: boolean }[] = [{ id: rootId, collapsedAbove: false }];
    while (stack.length) {
      const { id, collapsedAbove } = stack.pop()!;
      const w = W[id];
      if (id !== rootId) {
        const p = W[w.parent];
        w.depth = p.depth + Math.max(0, w.t.length ?? 0);
      }
      const hk = hkey(w.hash);
      if (!w.realLeaf && id !== rootId && !collapsedAbove && collapsedMap.has(hk)) {
        w.collapsed = true;
        usedStyleKeys.add('c' + hk);
      }
      if (w.realLeaf) {
        w.start = leafOrder.length;
        leafOrder.push(w.t.name ?? '');
      } else {
        w.start = leafOrder.length;
      }
      const hidden = collapsedAbove || w.collapsed;
      for (let k = w.children.length - 1; k >= 0; k--) stack.push({ id: W[w.children[k]].id, collapsedAbove: hidden });
      // end 在后面统一算
    }
  }
  // 后序：end、高度、折叠内部最远深度
  {
    const post: number[] = [];
    const stack = [rootId];
    while (stack.length) {
      const id = stack.pop()!;
      post.push(id);
      for (const c of W[id].children) stack.push(c);
    }
    for (let k = post.length - 1; k >= 0; k--) {
      const w = W[post[k]];
      if (w.realLeaf) {
        w.end = w.start;
        w.height = 0;
        w.maxInner = 0;
      } else {
        let end = -1;
        let h = 0;
        let mi = 0;
        let st = Infinity;
        for (const c of w.children) {
          const cw = W[c];
          end = Math.max(end, cw.end);
          st = Math.min(st, cw.start);
          h = Math.max(h, cw.height + 1);
          mi = Math.max(mi, cw.maxInner + Math.max(0, cw.t.length ?? 0));
        }
        w.start = st;
        w.end = end;
        w.height = w.collapsed ? 1 : h;
        w.maxInner = mi;
      }
    }
  }

  // ---- 可见节点、行号 ----
  const visible: number[] = [];
  let row = 0;
  {
    const walk = (id: number) => {
      const st: { id: number; state: number }[] = [{ id, state: 0 }];
      while (st.length) {
        const top = st[st.length - 1];
        const w = W[top.id];
        const terminal = w.realLeaf || w.collapsed;
        if (top.state === 0) {
          visible.push(top.id);
          w.isLeaf = terminal;
          if (terminal) {
            w.y = row++;
            st.pop();
            continue;
          }
          top.state = 1;
          for (let k = w.children.length - 1; k >= 0; k--) st.push({ id: w.children[k], state: 0 });
        } else {
          const first = W[w.children[0]];
          const last = W[w.children[w.children.length - 1]];
          w.y = (first.y + last.y) / 2;
          st.pop();
        }
      }
    };
    walk(rootId);
  }
  const nRows = Math.max(1, row);

  // ---- 颜色（祖先颜色向下传，更深的分组覆盖）、支持度 ----
  for (const id of visible) {
    const w = W[id];
    const hk = hkey(w.hash);
    const own = colorMap.get(hk);
    if (own) usedStyleKeys.add('k' + hk);
    w.color = own ?? (w.parent >= 0 ? W[w.parent].color : undefined);
    if (cladeLabelMap.has(hk)) usedStyleKeys.add('l' + hk);
  }
  {
    const shown = new Set<string>();
    for (const id of visible) {
      const w = W[id];
      if (w.realLeaf || id === rootId) continue;
      const hk = hkey(w.hash);
      const v = supportMap.get(hk);
      if (v === undefined) continue;
      const canon = [hkey(w.hash), hkey(xorH(allHash, w.hash))].sort()[0];
      if (shown.has(canon)) continue;
      shown.add(canon);
      w.support = v;
    }
  }
  for (const [what, m] of [['k', colorMap], ['c', collapsedMap], ['l', cladeLabelMap]] as const) {
    for (const hk of m.keys()) {
      if (!usedStyleKeys.has(what + hk)) {
        const label = what === 'k' ? '上色' : what === 'c' ? '折叠' : '标签';
        // 叶子颜色不会失效；只提示分组
        if (!(what === 'k' && [...allNames].some((n) => hkey(nameHash(n)) === hk))) {
          warnings.push(`有一个${label}过的分组在当前定根/当前树里不再是完整分支，暂时没有显示。`);
        }
      }
    }
  }

  // ---- 几何 ----
  const fs = style.fontSize;
  const rh = style.rowHeight;
  const lw = style.lineWidth;
  let maxDepth = 0;
  for (const id of visible) {
    const w = W[id];
    if (w.isLeaf) maxDepth = Math.max(maxDepth, w.depth + (w.collapsed ? w.maxInner : 0));
  }
  const scaled = style.branchLengths === 'scaled' && maxDepth > 0;
  if (style.branchLengths === 'scaled' && !(maxDepth > 0)) {
    warnings.push('这棵树没有分支长度，已改为不按比例显示。');
  }
  const H = W[rootId].height || 1;
  const labelOf = (w: Work): string => {
    if (w.collapsed) {
      const own = style.cladeLabels[leafOrder.slice(w.start, w.end + 1).sort().join('\n')];
      return own ?? `${w.end - w.start + 1} 个物种`;
    }
    const n = w.t.name ?? '';
    return style.labels[n] ?? n;
  };

  const parts: string[] = [];
  const under: string[] = [];
  const over: string[] = [];
  const nodesOut: RenderedNode[] = [];
  let minX = 0, minY = 0, maxX = 0, maxY = 0;
  const grow = (x: number, y: number) => {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };
  const stroke = (c?: string) => c ?? '#222222';
  const sel = opts.selectedId ?? null;
  const inSelected = (id: number): boolean => {
    if (sel === null || sel === undefined || !W[sel]) return false;
    let x = id;
    while (x >= 0) {
      if (x === sel) return true;
      x = W[x].parent;
    }
    return false;
  };
  const hit = (id: number, d: string) =>
    opts.interactive ? `<path d="${d}" class="ps-hit" data-id="${id}" stroke="transparent" stroke-width="${Math.max(8, lw + 6)}" fill="none"/>` : '';
  const ff = `font-family="${FONT_STACK}"`;
  const textStyle = `${ff} font-size="${fs}"`;

  if (style.layout === 'rectangular') {
    const width = style.width;
    const xOf = (w: Work): number => (scaled ? (w.depth / maxDepth) * width : ((H - w.height) / H) * width);
    const yOf = (w: Work): number => w.y * rh;
    for (const id of visible) {
      const w = W[id];
      const x = xOf(w);
      const y = yOf(w);
      const selected = inSelected(id);
      if (id !== rootId) {
        const p = W[w.parent];
        const px = xOf(p);
        const d = `M${fmt(px)},${fmt(y)}H${fmt(x)}`;
        if (selected) under.push(`<path d="${d}" stroke="#3B82F6" stroke-opacity="0.35" stroke-width="${lw + 6}" fill="none" stroke-linecap="round"/>`);
        parts.push(`<path d="${d}" stroke="${stroke(w.color)}" stroke-width="${lw}" fill="none" stroke-linecap="square"/>`);
        parts.push(hit(id, d));
        if (style.showBranchLengths && w.t.length !== undefined && x - px > 20) {
          parts.push(`<text x="${fmt((px + x) / 2)}" y="${fmt(y - 3)}" ${ff} font-size="${fmt(fs * 0.7)}" fill="#666" text-anchor="middle">${fmtLen(w.t.length)}</text>`);
        }
      } else {
        const d = `M${fmt(-8)},${fmt(y)}H0`;
        parts.push(`<path d="${d}" stroke="${stroke(w.color)}" stroke-width="${lw}" fill="none"/>`);
        grow(-8, y);
      }
      if (!w.isLeaf) {
        const first = W[w.children[0]];
        const last = W[w.children[w.children.length - 1]];
        const d = `M${fmt(x)},${fmt(yOf(first))}V${fmt(yOf(last))}`;
        if (selected) under.push(`<path d="${d}" stroke="#3B82F6" stroke-opacity="0.35" stroke-width="${lw + 6}" fill="none" stroke-linecap="round"/>`);
        parts.push(`<path d="${d}" stroke="${stroke(w.color)}" stroke-width="${lw}" fill="none" stroke-linecap="square"/>`);
        if (w.support !== undefined && style.showSupport && w.support >= style.supportThreshold) {
          parts.push(`<text x="${fmt(x - 3)}" y="${fmt(y - 4)}" ${ff} font-size="${fmt(fs * 0.75)}" fill="#555" text-anchor="end">${w.support}</text>`);
        }
        if (opts.interactive) {
          over.push(`<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${sel === id ? 5 : 3.5}" class="ps-node${sel === id ? ' ps-selected' : ''}" data-id="${id}"/>`);
        }
      } else {
        let tx = x + 5;
        if (w.collapsed) {
          const tip = scaled ? ((w.depth + w.maxInner) / maxDepth) * width : width;
          const tipX = Math.max(tip, x + 18);
          const h = rh * 0.42;
          parts.push(`<path d="M${fmt(x)},${fmt(y)}L${fmt(tipX)},${fmt(y - h)}V${fmt(y + h)}Z" fill="${w.color ?? '#999999'}" fill-opacity="0.35" stroke="${stroke(w.color)}" stroke-width="${lw}"/>`);
          if (opts.interactive) parts.push(`<path d="M${fmt(x)},${fmt(y)}L${fmt(tipX)},${fmt(y - h)}V${fmt(y + h)}Z" class="ps-hit" data-id="${id}" fill="transparent"/>`);
          tx = tipX + 5;
        }
        const label = labelOf(w);
        const italic = style.italic && !w.collapsed ? ' font-style="italic"' : '';
        const cls = opts.interactive ? ` class="ps-label${sel === id || selected ? ' ps-selected' : ''}" data-id="${id}"` : '';
        if (selected && opts.interactive) {
          under.push(`<rect x="${fmt(tx - 2)}" y="${fmt(y - fs * 0.7)}" width="${fmt(textWidth(label, fs) + 4)}" height="${fmt(fs * 1.4)}" rx="3" fill="#3B82F6" fill-opacity="0.15"/>`);
        }
        parts.push(`<text x="${fmt(tx)}" y="${fmt(y)}" dy="0.35em" ${textStyle}${italic} fill="${w.color ?? '#111111'}"${cls}>${xmlEscape(label)}</text>`);
        grow(tx + textWidth(label, fs), y + fs);
      }
      grow(x, y);
    }
    // 分组标签（括号）
    const cl = Object.entries(style.cladeLabels);
    if (cl.length) {
      const bx = maxX + 12;
      let extra = 0;
      for (const id of visible) {
        const w = W[id];
        if (w.realLeaf || w.collapsed) continue;
        const text = cladeLabelMap.get(hkey(w.hash));
        if (!text) continue;
        let top = Infinity, bottom = -Infinity;
        for (const v of visible) {
          const vw = W[v];
          if (vw.isLeaf && vw.start >= w.start && vw.end <= w.end) {
            top = Math.min(top, yOf(vw));
            bottom = Math.max(bottom, yOf(vw));
          }
        }
        const c = w.color ?? '#333333';
        parts.push(`<path d="M${fmt(bx)},${fmt(top - rh * 0.35)}H${fmt(bx + 4)}V${fmt(bottom + rh * 0.35)}H${fmt(bx)}" stroke="${c}" stroke-width="${Math.max(1.5, lw)}" fill="none"/>`);
        parts.push(`<text x="${fmt(bx + 10)}" y="${fmt((top + bottom) / 2)}" dy="0.35em" ${textStyle} font-weight="600" fill="${c}">${xmlEscape(text)}</text>`);
        extra = Math.max(extra, 10 + textWidth(text, fs) * 1.05);
      }
      grow(bx + extra, 0);
    }
    if (scaled && style.showScale) {
      const len = niceScale(maxDepth);
      const px = (len / maxDepth) * width;
      const y = nRows * rh + 8;
      parts.push(`<path d="M0,${fmt(y)}H${fmt(px)}M0,${fmt(y - 4)}V${fmt(y + 4)}M${fmt(px)},${fmt(y - 4)}V${fmt(y + 4)}" stroke="#222" stroke-width="1.2" fill="none"/>`);
      parts.push(`<text x="${fmt(px / 2)}" y="${fmt(y + fs + 2)}" ${ff} font-size="${fmt(fs * 0.8)}" fill="#222" text-anchor="middle">${fmtLen(len)}</text>`);
      grow(px, y + fs + 6);
    }
  } else {
    // 圆形布局
    const R = Math.max(style.width / 2, (nRows * rh) / (2 * Math.PI));
    const ang = (w: Work) => (2 * Math.PI * w.y) / nRows - Math.PI / 2;
    const rOf = (w: Work) => (scaled ? (w.depth / maxDepth) * R : ((H - w.height) / H) * R);
    const pt = (r: number, a: number): [number, number] => [r * Math.cos(a), r * Math.sin(a)];
    let maxLabelR = R;
    for (const id of visible) {
      const w = W[id];
      const a = ang(w);
      const r = rOf(w);
      const selected = inSelected(id);
      if (id !== rootId) {
        const pr = rOf(W[w.parent]);
        const [x0, y0] = pt(pr, a);
        const [x1, y1] = pt(r, a);
        const d = `M${fmt(x0)},${fmt(y0)}L${fmt(x1)},${fmt(y1)}`;
        if (selected) under.push(`<path d="${d}" stroke="#3B82F6" stroke-opacity="0.35" stroke-width="${lw + 6}" fill="none" stroke-linecap="round"/>`);
        parts.push(`<path d="${d}" stroke="${stroke(w.color)}" stroke-width="${lw}" fill="none"/>`);
        parts.push(hit(id, d));
        grow(x1, y1);
      }
      if (!w.isLeaf) {
        const a0 = ang(W[w.children[0]]);
        const a1 = ang(W[w.children[w.children.length - 1]]);
        if (r > 0 && a1 > a0) {
          const [x0, y0] = pt(r, a0);
          const [x1, y1] = pt(r, a1);
          const large = a1 - a0 > Math.PI ? 1 : 0;
          const d = `M${fmt(x0)},${fmt(y0)}A${fmt(r)},${fmt(r)} 0 ${large} 1 ${fmt(x1)},${fmt(y1)}`;
          if (selected) under.push(`<path d="${d}" stroke="#3B82F6" stroke-opacity="0.35" stroke-width="${lw + 6}" fill="none"/>`);
          parts.push(`<path d="${d}" stroke="${stroke(w.color)}" stroke-width="${lw}" fill="none"/>`);
        }
        const [nx, ny] = pt(r, a);
        if (w.support !== undefined && style.showSupport && w.support >= style.supportThreshold) {
          parts.push(`<text x="${fmt(nx)}" y="${fmt(ny - 3)}" ${ff} font-size="${fmt(fs * 0.7)}" fill="#555" text-anchor="middle">${w.support}</text>`);
        }
        if (opts.interactive) over.push(`<circle cx="${fmt(nx)}" cy="${fmt(ny)}" r="${sel === id ? 5 : 3.5}" class="ps-node${sel === id ? ' ps-selected' : ''}" data-id="${id}"/>`);
      } else {
        let lr = r + 5;
        if (w.collapsed) {
          const tip = Math.max(scaled ? ((w.depth + w.maxInner) / maxDepth) * R : R, r + 18);
          const da = Math.min(0.4, (Math.PI / nRows) * 0.8);
          const [x0, y0] = pt(r, a);
          const [x1, y1] = pt(tip, a - da);
          const [x2, y2] = pt(tip, a + da);
          const d = `M${fmt(x0)},${fmt(y0)}L${fmt(x1)},${fmt(y1)}L${fmt(x2)},${fmt(y2)}Z`;
          parts.push(`<path d="${d}" fill="${w.color ?? '#999999'}" fill-opacity="0.35" stroke="${stroke(w.color)}" stroke-width="${lw}"/>`);
          if (opts.interactive) parts.push(`<path d="${d}" class="ps-hit" data-id="${id}" fill="transparent"/>`);
          lr = tip + 5;
        }
        const label = labelOf(w);
        const [lx, ly] = pt(lr, a);
        let deg = (a * 180) / Math.PI;
        const left = Math.cos(a) < 0;
        if (left) deg += 180;
        const italic = style.italic && !w.collapsed ? ' font-style="italic"' : '';
        const cls = opts.interactive ? ` class="ps-label${sel === id || selected ? ' ps-selected' : ''}" data-id="${id}"` : '';
        parts.push(`<text x="${fmt(lx)}" y="${fmt(ly)}" dy="0.35em" ${textStyle}${italic} fill="${w.color ?? '#111111'}" text-anchor="${left ? 'end' : 'start'}" transform="rotate(${fmt(deg)} ${fmt(lx)} ${fmt(ly)})"${cls}>${xmlEscape(label)}</text>`);
        const [ex, ey] = pt(lr + textWidth(label, fs), a);
        maxLabelR = Math.max(maxLabelR, lr + textWidth(label, fs));
        grow(ex, ey);
        grow(lx, ly);
      }
    }
    // 分组标签：画在所有物种名外侧的一段圆弧 + 文字
    if (Object.keys(style.cladeLabels).length) {
      const br = maxLabelR + 10;
      const step = (2 * Math.PI) / nRows;
      for (const id of visible) {
        const w = W[id];
        if (w.realLeaf || w.collapsed) continue;
        const text = cladeLabelMap.get(hkey(w.hash));
        if (!text) continue;
        let a0 = Infinity;
        let a1 = -Infinity;
        for (const v of visible) {
          const vw = W[v];
          if (vw.isLeaf && vw.start >= w.start && vw.end <= w.end) {
            a0 = Math.min(a0, ang(vw));
            a1 = Math.max(a1, ang(vw));
          }
        }
        a0 -= step * 0.35;
        a1 += step * 0.35;
        const c = w.color ?? '#333333';
        const [x0, y0] = pt(br, a0);
        const [x1, y1] = pt(br, a1);
        const large = a1 - a0 > Math.PI ? 1 : 0;
        parts.push(`<path d="M${fmt(x0)},${fmt(y0)}A${fmt(br)},${fmt(br)} 0 ${large} 1 ${fmt(x1)},${fmt(y1)}" stroke="${c}" stroke-width="${Math.max(2, lw * 1.5)}" fill="none"/>`);
        const am = (a0 + a1) / 2;
        const [tx, ty] = pt(br + 8, am);
        let deg = (am * 180) / Math.PI;
        const left = Math.cos(am) < 0;
        if (left) deg += 180;
        parts.push(`<text x="${fmt(tx)}" y="${fmt(ty)}" dy="0.35em" ${textStyle} font-weight="600" fill="${c}" text-anchor="${left ? 'end' : 'start'}" transform="rotate(${fmt(deg)} ${fmt(tx)} ${fmt(ty)})">${xmlEscape(text)}</text>`);
        const [ex, ey] = pt(br + 8 + textWidth(text, fs) * 1.05, am);
        grow(ex, ey);
        grow(x0, y0);
        grow(x1, y1);
      }
    }
    if (scaled && style.showScale) {
      const len = niceScale(maxDepth);
      const px = (len / maxDepth) * R;
      const y = maxY + fs + 10;
      const x0 = minX;
      parts.push(`<path d="M${fmt(x0)},${fmt(y)}H${fmt(x0 + px)}M${fmt(x0)},${fmt(y - 4)}V${fmt(y + 4)}M${fmt(x0 + px)},${fmt(y - 4)}V${fmt(y + 4)}" stroke="#222" stroke-width="1.2" fill="none"/>`);
      parts.push(`<text x="${fmt(x0 + px / 2)}" y="${fmt(y + fs + 2)}" ${ff} font-size="${fmt(fs * 0.8)}" fill="#222" text-anchor="middle">${fmtLen(len)}</text>`);
      grow(x0 + px, y + fs + 6);
    }
  }

  for (const id of visible) {
    const w = W[id];
    nodesOut.push({
      id,
      isLeaf: w.isLeaf,
      isRoot: id === rootId,
      name: w.realLeaf ? w.t.name : undefined,
      label: w.isLeaf ? labelOf(w) : '',
      start: w.start,
      end: w.end,
      support: w.support,
      collapsed: w.collapsed,
      color: w.color,
      length: w.t.length,
    });
  }

  const pad = 16;
  const vbX = minX - pad;
  const vbY = minY - pad - fs;
  const width = Math.ceil(maxX - minX + 2 * pad);
  const height = Math.ceil(maxY - minY + 2 * pad + fs);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${fmt(vbX)} ${fmt(vbY)} ${width} ${height}">` +
    (opts.title ? `<title>${xmlEscape(opts.title)}</title>` : '') +
    `<rect x="${fmt(vbX)}" y="${fmt(vbY)}" width="${width}" height="${height}" fill="#ffffff"/>` +
    under.join('') +
    parts.join('') +
    over.join('') +
    `</svg>`;
  return { svg, width, height, nodes: nodesOut, leafOrder, warnings: [...new Set(warnings)], rootNote };
}

function fmtLen(x: number): string {
  if (x === 0) return '0';
  const a = Math.abs(x);
  if (a >= 0.01) return Number(x.toPrecision(3)).toString();
  return x.toExponential(1);
}

/** 由渲染结果中的节点得到它的分组键（排序后的物种名） */
export function keyOfNode(r: RenderResult, n: RenderedNode): string {
  return r.leafOrder.slice(n.start, n.end + 1).sort().join('\n');
}
