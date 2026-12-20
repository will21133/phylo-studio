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
import { matchMeta, columnScale, MISSING_COLOR, type MetaTable, type ColumnScale } from './annotate.ts';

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
  /** 注释表中这个物种的各列值 */
  meta?: Record<string, string>;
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
  /** 物种注释表（用于按列上色、色带、图例） */
  meta?: MetaTable | null;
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

const OPEN_NOMEN = new Set(['sp', 'spp', 'cf', 'aff', 'nr']);
/** 斜体只用于拉丁学名部分（属名 + 种加词），登录号、中文名等保持正体。 */
export function italicSpan(label: string): [string, string, string] {
  const re = /(^|[\s_（(])([A-Z][a-z]+)([ _]+)([a-z][a-z-]+)(?:([ _]+)([a-z][a-z-]{2,}))?/g;
  const m = re.exec(label);
  if (m) {
    const start = m.index + m[1].length;
    let it: string;
    if (OPEN_NOMEN.has(m[4])) it = m[2];
    else if (m[5] && !OPEN_NOMEN.has(m[6]) && !/^(subsp|var|ssp)$/.test(m[6])) it = m[2] + m[3] + m[4] + m[5] + m[6];
    else it = m[2] + m[3] + m[4];
    return [label.slice(0, start), it, label.slice(start + it.length)];
  }
  if (/[\u3400-\u9fff\d]/.test(label)) return [label, '', ''];
  return ['', label, ''];
}

/** 物种名最长显示 max 个字符（按字符计，不拆开汉字或表情），超出部分用“…”代替；max 为 0 或未设置时不截断。 */
export function clipLabel(label: string, max: number | undefined): string {
  if (!max || max <= 0) return label;
  const chars = Array.from(label);
  if (chars.length <= max) return label;
  return chars.slice(0, Math.max(1, max - 1)).join('').trimEnd() + '…';
}

function labelMarkup(label: string, italic: boolean): string {
  if (!italic) return xmlEscape(label);
  const [a, it, b] = italicSpan(label);
  return `${xmlEscape(a)}${it ? `<tspan font-style="italic">${xmlEscape(it)}</tspan>` : ''}${xmlEscape(b)}`;
}

/** 按样式定根并排序（树图和导出的 Newick 共用，保证一致）。 */
export function applyRootStyle(input: TNode, style: TreeStyle): { tree: TNode; note: string; warnings: string[] } {
  const warnings: string[] = [];
  let tree = input;
  let note: string;
  const allSet = new Set(leafNames(tree));
  if (style.root.mode === 'outgroup') {
    const taxa = style.root.taxa.filter((t) => allSet.has(t));
    const missing = style.root.taxa.length - taxa.length;
    const r = taxa.length ? rootWithOutgroup(tree, taxa) : null;
    if (r) {
      tree = r;
      note = `以 ${taxa.length === 1 ? '“' + taxa[0] + '”' : taxa.length + ' 个物种'} 为外类群定根`;
      if (missing) warnings.push(`外类群里有 ${missing} 个物种在当前树中不存在，已忽略。`);
    } else {
      tree = rootAtMidpoint(tree);
      note = '中点定根';
      warnings.push(
        taxa.length
          ? '指定的外类群在这棵树里不是一个完整的分支，暂时改用中点定根。请重新选择外类群。'
          : '指定的外类群在这棵树里都不存在，暂时改用中点定根。',
      );
    }
  } else if (style.root.mode === 'midpoint') {
    tree = rootAtMidpoint(tree);
    note = '中点定根';
  } else {
    note = '按文件原样显示（未重新定根）';
  }
  if (style.ladderize !== 'none') ladderize(tree, style.ladderize);
  return { tree, note, warnings };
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

  const rooted = applyRootStyle(tree, style);
  tree = rooted.tree;
  const rootNote = rooted.note;
  warnings.push(...rooted.warnings);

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

  // ---- 注释表：按列上色、色带 ----
  const metaVals = opts.meta ? matchMeta(opts.meta, allNames).values : null;
  const scales = new Map<string, ColumnScale>();
  const getScale = (col: string): ColumnScale | null => {
    if (!metaVals || !opts.meta!.columns.includes(col)) return null;
    let sc = scales.get(col);
    if (!sc) {
      sc = columnScale(col, allNames.map((n) => metaVals.get(n)?.[col] ?? ''), style.valueColors[col] ?? {}, opts.meta!.columns.indexOf(col), style.columnKinds?.[col] ?? 'auto');
      scales.set(col, sc);
    }
    return sc;
  };
  const valOf = (name: string | undefined, col: string) => (name === undefined ? undefined : metaVals?.get(name)?.[col]);
  const cbScale = style.colorBy ? getScale(style.colorBy.column) : null;
  if (cbScale && Object.keys(style.colors).length)
    warnings.push(`有 ${Object.keys(style.colors).length} 处手动设置的颜色优先于按“${style.colorBy!.column}”上色，这些物种在图上的颜色可能与图例不同。`);
  if (style.colorBy && !cbScale) warnings.push(opts.meta ? `注释表中没有“${style.colorBy.column}”这一列。` : '还没有导入注释表。');
  const stripCols = style.strips.filter((c) => getScale(c));
  if (style.strips.length > stripCols.length && opts.meta) warnings.push('部分色带对应的列在注释表中不存在。');
  // 每个节点下所有物种是否同属一组（后序；子节点编号总是大于父节点）
  const groupVal: (string | undefined)[] = new Array(W.length);
  if (cbScale) {
    const col = style.colorBy!.column;
    for (let id = W.length - 1; id >= 0; id--) {
      const w = W[id];
      if (w.realLeaf) {
        const v = valOf(w.t.name, col);
        groupVal[id] = v === '' ? undefined : v;
      } else {
        const first = groupVal[w.children[0]];
        groupVal[id] = first !== undefined && w.children.every((c) => groupVal[c] === first) ? first : undefined;
      }
    }
  }
  const lc = (w: Work): string | undefined => w.color ?? (cbScale && groupVal[w.id] !== undefined ? cbScale.color(groupVal[w.id]) : undefined);
  const bc = (w: Work): string | undefined => w.color ?? (cbScale && style.colorBy!.target === 'both' && groupVal[w.id] !== undefined ? cbScale.color(groupVal[w.id]) : undefined);
  const stripColor = (w: Work, sc: ColumnScale): { color: string; value: string } => {
    if (w.realLeaf) {
      const v = valOf(w.t.name, sc.column) ?? '';
      return { color: sc.color(v), value: v };
    }
    const vals = new Set(leafOrder.slice(w.start, w.end + 1).map((n) => valOf(n, sc.column) ?? ''));
    if (vals.size === 1) {
      const v = [...vals][0];
      return { color: sc.color(v), value: v };
    }
    return { color: '#BBBBBB', value: '多个值' };
  };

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
        parts.push(`<path d="${d}" stroke="${stroke(bc(w))}" stroke-width="${lw}" fill="none" stroke-linecap="square"/>`);
        parts.push(hit(id, d));
        if (style.showBranchLengths && w.t.length !== undefined && x - px > 20) {
          parts.push(`<text x="${fmt((px + x) / 2)}" y="${fmt(y - 3)}" ${ff} font-size="${fmt(fs * 0.7)}" fill="#666" text-anchor="middle">${fmtLen(w.t.length)}</text>`);
        }
      } else {
        const d = `M${fmt(-8)},${fmt(y)}H0`;
        parts.push(`<path d="${d}" stroke="${stroke(bc(w))}" stroke-width="${lw}" fill="none"/>`);
        grow(-8, y);
      }
      if (!w.isLeaf) {
        const first = W[w.children[0]];
        const last = W[w.children[w.children.length - 1]];
        const d = `M${fmt(x)},${fmt(yOf(first))}V${fmt(yOf(last))}`;
        if (selected) under.push(`<path d="${d}" stroke="#3B82F6" stroke-opacity="0.35" stroke-width="${lw + 6}" fill="none" stroke-linecap="round"/>`);
        parts.push(`<path d="${d}" stroke="${stroke(bc(w))}" stroke-width="${lw}" fill="none" stroke-linecap="square"/>`);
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
          parts.push(`<path d="M${fmt(x)},${fmt(y)}L${fmt(tipX)},${fmt(y - h)}V${fmt(y + h)}Z" fill="${bc(w) ?? '#999999'}" fill-opacity="0.35" stroke="${stroke(bc(w))}" stroke-width="${lw}"/>`);
          if (opts.interactive) parts.push(`<path d="M${fmt(x)},${fmt(y)}L${fmt(tipX)},${fmt(y - h)}V${fmt(y + h)}Z" class="ps-hit" data-id="${id}" fill="transparent"/>`);
          tx = tipX + 5;
        }
        const full = labelOf(w);
        const label = clipLabel(full, style.maxLabelLength);
        const titleTag = opts.interactive && label !== full ? `<title>${xmlEscape(full)}</title>` : '';
        const cls = opts.interactive ? ` class="ps-label${sel === id || selected ? ' ps-selected' : ''}" data-id="${id}"` : '';
        if (selected && opts.interactive) {
          under.push(`<rect x="${fmt(tx - 2)}" y="${fmt(y - fs * 0.7)}" width="${fmt(textWidth(label, fs) + 4)}" height="${fmt(fs * 1.4)}" rx="3" fill="#3B82F6" fill-opacity="0.15"/>`);
        }
        parts.push(`<text x="${fmt(tx)}" y="${fmt(y)}" dy="0.35em" ${textStyle} fill="${lc(w) ?? '#111111'}"${cls}>${titleTag}${labelMarkup(label, style.italic && !w.collapsed)}</text>`);
        grow(tx + textWidth(label, fs), y + fs);
      }
      grow(x, y);
    }
    // 色带
    if (stripCols.length) {
      const sw = Math.max(8, Math.min(18, rh * 0.9));
      const sh = Math.max(3, rh * 0.86);
      let sx = maxX + 10;
      for (const col of stripCols) {
        const sc = getScale(col)!;
        for (const id of visible) {
          const w = W[id];
          if (!w.isLeaf) continue;
          const y = yOf(w);
          const { color, value } = stripColor(w, sc);
          parts.push(`<rect x="${fmt(sx)}" y="${fmt(y - sh / 2)}" width="${fmt(sw)}" height="${fmt(sh)}" fill="${color}">${opts.interactive ? `<title>${xmlEscape(col + '：' + (value || '缺失'))}</title>` : ''}</rect>`);
        }
        const hx = sx + sw / 2;
        const hy = -rh * 0.7;
        parts.push(`<text x="${fmt(hx)}" y="${fmt(hy)}" ${ff} font-size="${fmt(fs * 0.75)}" fill="#444" transform="rotate(-60 ${fmt(hx)} ${fmt(hy)})">${xmlEscape(col)}</text>`);
        const tw = textWidth(col, fs * 0.75);
        grow(hx + tw * 0.5 + 4, hy - tw * 0.87 - 4);
        sx += sw + 3;
      }
      grow(sx, 0);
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
        const c = w.color ?? bc(w) ?? '#333333';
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
        parts.push(`<path d="${d}" stroke="${stroke(bc(w))}" stroke-width="${lw}" fill="none"/>`);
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
          parts.push(`<path d="${d}" stroke="${stroke(bc(w))}" stroke-width="${lw}" fill="none"/>`);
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
          parts.push(`<path d="${d}" fill="${bc(w) ?? '#999999'}" fill-opacity="0.35" stroke="${stroke(bc(w))}" stroke-width="${lw}"/>`);
          if (opts.interactive) parts.push(`<path d="${d}" class="ps-hit" data-id="${id}" fill="transparent"/>`);
          lr = tip + 5;
        }
        const full = labelOf(w);
        const label = clipLabel(full, style.maxLabelLength);
        const titleTag = opts.interactive && label !== full ? `<title>${xmlEscape(full)}</title>` : '';
        const [lx, ly] = pt(lr, a);
        let deg = (a * 180) / Math.PI;
        const left = Math.cos(a) < 0;
        if (left) deg += 180;
        const cls = opts.interactive ? ` class="ps-label${sel === id || selected ? ' ps-selected' : ''}" data-id="${id}"` : '';
        parts.push(`<text x="${fmt(lx)}" y="${fmt(ly)}" dy="0.35em" ${textStyle} fill="${lc(w) ?? '#111111'}" text-anchor="${left ? 'end' : 'start'}" transform="rotate(${fmt(deg)} ${fmt(lx)} ${fmt(ly)})"${cls}>${titleTag}${labelMarkup(label, style.italic && !w.collapsed)}</text>`);
        const [ex, ey] = pt(lr + textWidth(label, fs), a);
        maxLabelR = Math.max(maxLabelR, lr + textWidth(label, fs));
        grow(ex, ey);
        grow(lx, ly);
      }
    }
    // 色带：物种名外侧的环
    if (stripCols.length) {
      const step = (2 * Math.PI) / nRows;
      const sw = Math.max(8, Math.min(18, rh * 0.9));
      let r0 = maxLabelR + 8;
      for (const col of stripCols) {
        const sc = getScale(col)!;
        const r1 = r0 + sw;
        for (const id of visible) {
          const w = W[id];
          if (!w.isLeaf) continue;
          const a = ang(w);
          const a0 = a - step * 0.47;
          const a1 = a + step * 0.47;
          const { color, value } = stripColor(w, sc);
          const [x0, y0] = pt(r0, a0);
          const [x1, y1] = pt(r0, a1);
          const [x2, y2] = pt(r1, a1);
          const [x3, y3] = pt(r1, a0);
          const large = a1 - a0 > Math.PI ? 1 : 0;
          parts.push(`<path d="M${fmt(x0)},${fmt(y0)}A${fmt(r0)},${fmt(r0)} 0 ${large} 1 ${fmt(x1)},${fmt(y1)}L${fmt(x2)},${fmt(y2)}A${fmt(r1)},${fmt(r1)} 0 ${large} 0 ${fmt(x3)},${fmt(y3)}Z" fill="${color}">${opts.interactive ? `<title>${xmlEscape(col + '：' + (value || '缺失'))}</title>` : ''}</path>`);
          grow(x2, y2);
          grow(x3, y3);
        }
        r0 = r1 + 3;
      }
      maxLabelR = r0;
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
        const c = w.color ?? bc(w) ?? '#333333';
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
      meta: w.realLeaf && metaVals ? metaVals.get(w.t.name ?? '') : undefined,
    });
  }

  // ---- 图例 ----
  const legendScales: ColumnScale[] = [];
  if (style.legend) {
    if (cbScale) legendScales.push(cbScale);
    for (const c of stripCols) if (!legendScales.some((x) => x.column === c)) legendScales.push(getScale(c)!);
  }
  const defs: string[] = [];
  if (legendScales.length) {
    const lx0 = minX;
    let ly = maxY + fs * 1.6;
    const maxW = Math.max(320, maxX - minX);
    const lf = Math.max(9, fs * 0.85);
    legendScales.forEach((sc, si) => {
      parts.push(`<text x="${fmt(lx0)}" y="${fmt(ly)}" ${ff} font-size="${fmt(lf)}" font-weight="600" fill="#222">${xmlEscape(sc.column)}</text>`);
      grow(lx0 + textWidth(sc.column, lf), ly);
      ly += lf * 0.9;
      if (sc.kind === 'numeric') {
        const gid = `lg${si}_${Math.abs(sc.column.split('').reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) | 0, 7))}`;
        defs.push(`<linearGradient id="${gid}" x1="0" x2="1" y1="0" y2="0">${['#440154', '#3B528B', '#21918C', '#5EC962', '#FDE725'].map((c, i) => `<stop offset="${i * 25}%" stop-color="${c}"/>`).join('')}</linearGradient>`);
        parts.push(`<rect x="${fmt(lx0)}" y="${fmt(ly)}" width="140" height="${fmt(lf * 0.9)}" fill="url(#${gid})"/>`);
        const fmtN = (v: number) => (Math.abs(v) >= 1000 || Number.isInteger(v) ? String(Math.round(v)) : v.toPrecision(3));
        parts.push(`<text x="${fmt(lx0)}" y="${fmt(ly + lf * 2.1)}" ${ff} font-size="${fmt(lf * 0.9)}" fill="#444">${fmtN(sc.min)}</text>`);
        parts.push(`<text x="${fmt(lx0 + 140)}" y="${fmt(ly + lf * 2.1)}" ${ff} font-size="${fmt(lf * 0.9)}" fill="#444" text-anchor="end">${fmtN(sc.max)}</text>`);
        grow(lx0 + 140, ly + lf * 2.4);
        ly += lf * 3.4;
      } else {
        const items = [...sc.categories.map((c) => ({ label: c.value, color: c.color }))];
        if (allNames.some((n) => !(valOf(n, sc.column) ?? ''))) items.push({ label: /[\u3400-\u9fff]/.test(sc.column + sc.categories.map((c) => c.value).join('')) ? '缺失' : 'NA', color: MISSING_COLOR });
        let x = lx0;
        for (const it of items) {
          const w = lf * 1.3 + textWidth(it.label, lf) + lf * 1.2;
          if (x > lx0 && x + w - lx0 > maxW) {
            x = lx0;
            ly += lf * 1.6;
          }
          parts.push(`<rect x="${fmt(x)}" y="${fmt(ly - lf * 0.05)}" width="${fmt(lf)}" height="${fmt(lf)}" rx="2" fill="${it.color}"/>`);
          parts.push(`<text x="${fmt(x + lf * 1.3)}" y="${fmt(ly + lf * 0.45)}" dy="0.35em" ${ff} font-size="${fmt(lf)}" fill="#333">${xmlEscape(it.label)}</text>`);
          grow(x + w, ly + lf * 1.2);
          x += w;
        }
        ly += lf * 2.6;
      }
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
    (defs.length ? `<defs>${defs.join('')}</defs>` : '') +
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
