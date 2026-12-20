import { UserError } from './util.ts';

/** 有根树节点。叶子有 name；内部节点可以有 label（例如支持度）。 */
export interface TNode {
  name?: string;
  length?: number;
  label?: string;
  /** 注释里的属性，如 FigTree / BEAST / MrBayes 的 [&label=95,posterior=0.99]、NHX 的 [&&NHX:B=95]（键为小写） */
  attrs?: Record<string, string>;
  children: TNode[];
}

// ---------------- Newick ----------------

/** 解析 [&...] 注释的内容（不含方括号）。支持 key=value 逗号分隔（值可带引号或花括号），以及 &&NHX:key=value:key=value。 */
export function parseAnnotation(body: string, into: Record<string, string> = {}): Record<string, string> {
  let s = body.trim();
  if (!s.startsWith('&')) return into;
  let sep = ',';
  if (/^&&NHX:/i.test(s)) {
    s = s.slice(6);
    sep = ':';
  } else s = s.replace(/^&+/, '');
  const parts: string[] = [];
  let cur = '';
  let depth = 0;
  let q: string | null = null;
  for (const ch of s) {
    if (q) {
      if (ch === q) q = null;
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      q = ch;
      cur += ch;
    } else if (ch === '{') {
      depth++;
      cur += ch;
    } else if (ch === '}') {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === sep && depth === 0) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  parts.push(cur);
  for (const p of parts) {
    const eq = p.indexOf('=');
    if (eq <= 0) continue;
    const key = p.slice(0, eq).trim().toLowerCase();
    let val = p.slice(eq + 1).trim();
    if (/^(["']).*\1$/s.test(val)) val = val.slice(1, -1);
    if (key) into[key] = val;
  }
  return into;
}

/**
 * 读取 Newick。注意：
 * - 不带引号的下划线保持原样（不转换为空格），这样 IQ-TREE 等软件输出的名字能与序列名对上；
 * - 方括号注释在引号外才算注释，引号内的方括号是名字的一部分；
 * - [&...] 注释里的属性保存在节点的 attrs 上（用于读取 FigTree / MrBayes / BEAST 的支持度）。
 */
export function parseNewick(input: string): TNode {
  const s = input.trim();
  if (!s) throw new UserError('树文件是空的。');
  let i = 0;
  // 当前节点收集到的注释（由 node() 切换）
  let bucket: string[] = [];
  const peek = () => s[i];
  const skipWs = () => {
    for (;;) {
      while (i < s.length && /\s/.test(s[i])) i++;
      if (s[i] !== '[') return;
      const start = i;
      let depth = 0;
      for (; i < s.length; i++) {
        if (s[i] === '[') depth++;
        else if (s[i] === ']' && --depth === 0) break;
      }
      if (i >= s.length) throw new UserError(`树文件格式错误：第 ${start + 1} 个字符处的方括号注释没有闭合。`);
      bucket.push(s.slice(start + 1, i));
      i++;
    }
  };
  const readName = (): string => {
    skipWs();
    if (s[i] === "'" || s[i] === '"') {
      const qc = s[i];
      i++;
      let out = '';
      while (i < s.length) {
        if (s[i] === qc) {
          if (s[i + 1] === qc) {
            out += qc;
            i += 2;
            continue;
          }
          i++;
          return out;
        }
        out += s[i++];
      }
      throw new UserError('树文件格式错误：引号没有闭合。');
    }
    const st = i;
    while (i < s.length && !/[(),:;\s\[]/.test(s[i])) i++;
    return s.slice(st, i);
  };
  const numRe = /[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?/y;
  const readLength = (): number | undefined => {
    skipWs();
    if (s[i] !== ':') return undefined;
    i++;
    skipWs();
    numRe.lastIndex = i;
    const m = numRe.exec(s);
    if (!m) throw new UserError(`树文件格式错误：第 ${i + 1} 个字符附近的分支长度不是数字。`);
    i += m[0].length;
    return parseFloat(m[0]);
  };
  const node = (depth: number): TNode => {
    if (depth > 10000) throw new UserError('树的层级太深，无法读取。');
    const n: TNode = { children: [] };
    const saved = bucket;
    const mine: string[] = [];
    bucket = mine;
    skipWs();
    if (peek() === '(') {
      i++;
      for (;;) {
        n.children.push(node(depth + 1));
        skipWs();
        if (peek() === ',') {
          i++;
          continue;
        }
        if (peek() === ')') {
          i++;
          break;
        }
        throw new UserError(`树文件格式错误：第 ${i + 1} 个字符附近缺少逗号或右括号。`);
      }
      const label = readName();
      if (label) n.label = label;
    } else {
      const name = readName();
      if (!name) throw new UserError(`树文件格式错误：第 ${i + 1} 个字符附近有一个没有名字的叶子。`);
      n.name = name;
    }
    const len = readLength();
    if (len !== undefined) n.length = len;
    skipWs();
    bucket = saved;
    if (mine.length) {
      const attrs: Record<string, string> = {};
      for (const c of mine) parseAnnotation(c, attrs);
      if (Object.keys(attrs).length) n.attrs = attrs;
    }
    return n;
  };
  const root = node(0);
  skipWs();
  if (s[i] === ';') i++;
  skipWs();
  if (i < s.length) throw new UserError('树文件格式错误：分号后面还有多余的内容（目前一次只能读一棵树）。');
  const names = leafNames(root);
  if (names.length < 2) throw new UserError('树里至少要有 2 个叶子。');
  if (new Set(names).size !== names.length) throw new UserError('树里有重复的叶子名称。');
  return root;
}

function quoteName(name: string): string {
  if (/^[A-Za-z0-9.\-]+$/.test(name)) return name;
  if (/^[^\s(),:;'\[\]_]+$/.test(name)) return name;
  return "'" + name.replace(/'/g, "''") + "'";
}

function fmtLen(x: number): string {
  if (x === 0) return '0';
  return Number(x.toPrecision(8)).toString();
}

export function toNewick(root: TNode, opts: { labels?: boolean } = {}): string {
  const rec = (n: TNode): string => {
    let out = '';
    if (n.children.length) {
      out = '(' + n.children.map(rec).join(',') + ')';
      if (opts.labels !== false && n.label) out += quoteName(n.label);
    } else {
      out = quoteName(n.name ?? '');
    }
    if (n.length !== undefined && Number.isFinite(n.length)) out += ':' + fmtLen(n.length);
    return out;
  };
  return rec(root) + ';';
}

// ---------------- 基本工具 ----------------

export function leafNames(root: TNode): string[] {
  const out: string[] = [];
  const stack = [root];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.children.length === 0) out.push(n.name ?? '');
    else for (let k = n.children.length - 1; k >= 0; k--) stack.push(n.children[k]);
  }
  return out;
}

export function cloneTree(n: TNode): TNode {
  return JSON.parse(JSON.stringify(n));
}

/** 有根分支（clade）的键：分支下所有叶子名排序后用换行连接。用于把样式绑定到“这一群物种”上。 */
export function cladeKey(names: Iterable<string>): string {
  return [...names].sort().join('\n');
}

/**
 * 无根划分（split）的键：与定根无关，用于支持度。
 * 规则：取不包含“排序后第一个物种”的那一侧，再排序连接。
 */
export function splitKey(side: Set<string>, allSorted: string[]): string {
  const ref = allSorted[0];
  let names: string[];
  if (side.has(ref)) names = allSorted.filter((x) => !side.has(x));
  else names = [...side].sort();
  return names.join('\n');
}

/** 计算树中所有非平凡划分 → 节点上的标签值（如果是数字的话） */
export function collectSplits(root: TNode): Map<string, number | undefined> {
  const all = leafNames(root).sort();
  const n = all.length;
  const out = new Map<string, number | undefined>();
  const rec = (node: TNode, isRoot: boolean): Set<string> => {
    if (!node.children.length) return new Set([node.name!]);
    const s = new Set<string>();
    for (const c of node.children) for (const x of rec(c, false)) s.add(x);
    if (!isRoot && s.size > 1 && s.size < n - 1) {
      const key = splitKey(s, all);
      const v = node.label !== undefined && node.label !== '' ? parseFloat(node.label) : undefined;
      const prev = out.get(key);
      out.set(key, v !== undefined && Number.isFinite(v) ? v : prev);
    }
    return s;
  };
  rec(root, true);
  return out;
}

// ---------------- 无根图与定根 ----------------

interface GNode {
  id: number;
  name?: string;
  adj: { to: number; len: number }[];
}

function toGraph(root: TNode): GNode[] {
  const g: GNode[] = [];
  const add = (name?: string): number => {
    g.push({ id: g.length, name, adj: [] });
    return g.length - 1;
  };
  const link = (a: number, b: number, len: number) => {
    g[a].adj.push({ to: b, len });
    g[b].adj.push({ to: a, len });
  };
  const rec = (n: TNode): number => {
    const id = add(n.children.length ? undefined : n.name);
    for (const c of n.children) {
      const cid = rec(c);
      link(id, cid, Math.max(0, c.length ?? 0));
    }
    return id;
  };
  const r = rec(root);
  // 根如果只有两个孩子，把它“压掉”，合并成一条边
  if (root.children.length === 2) {
    const [a, b] = g[r].adj;
    g[a.to].adj = g[a.to].adj.filter((e) => e.to !== r);
    g[b.to].adj = g[b.to].adj.filter((e) => e.to !== r);
    link(a.to, b.to, a.len + b.len);
    g[r].adj = [];
  }
  return g;
}

function buildRooted(g: GNode[], from: number, parent: number, len: number | undefined): TNode {
  const node: TNode = { children: [] };
  if (len !== undefined) node.length = len;
  const stack: { id: number; par: number; t: TNode }[] = [{ id: from, par: parent, t: node }];
  while (stack.length) {
    const { id, par, t } = stack.pop()!;
    const gn = g[id];
    if (gn.name !== undefined && gn.adj.length <= 1) t.name = gn.name;
    for (const e of gn.adj) {
      if (e.to === par) continue;
      const child: TNode = { children: [], length: e.len };
      t.children.push(child);
      stack.push({ id: e.to, par: id, t: child });
    }
    if (t.children.length === 0 && t.name === undefined) t.name = gn.name ?? '';
  }
  return node;
}

function rootOnEdge(g: GNode[], a: number, b: number, len: number, fracFromA: number): TNode {
  const la = len * fracFromA;
  const lb = len - la;
  const left = buildRooted(g, a, b, la);
  const right = buildRooted(g, b, a, lb);
  return { children: [left, right] };
}

/** 计算无根图里每条有向边 (u→v) 指向 v 那一侧的叶子集合 */
function sideLeaves(g: GNode[], u: number, v: number): Set<string> {
  const out = new Set<string>();
  const stack: [number, number][] = [[v, u]];
  while (stack.length) {
    const [x, p] = stack.pop()!;
    if (g[x].name !== undefined && g[x].adj.length <= 1) out.add(g[x].name!);
    for (const e of g[x].adj) if (e.to !== p) stack.push([e.to, x]);
  }
  return out;
}

/** 以一组外类群物种定根。外类群在无根树上必须是一个完整的分支，否则返回 null。 */
export function rootWithOutgroup(root: TNode, outgroup: string[]): TNode | null {
  const g = toGraph(root);
  const target = new Set(outgroup);
  const all = new Set(leafNames(root));
  if (target.size === 0 || target.size >= all.size) return null;
  for (const x of target) if (!all.has(x)) return null;
  for (const u of g) {
    for (const e of u.adj) {
      if (u.id > e.to) continue;
      const side = sideLeaves(g, u.id, e.to);
      const match =
        (side.size === target.size && [...side].every((x) => target.has(x))) ||
        (side.size === all.size - target.size && [...side].every((x) => !target.has(x)));
      if (match) {
        const t = rootOnEdge(g, u.id, e.to, e.len, 0.5);
        // 让外类群排在下面（第二个孩子）更符合习惯
        const firstLeaves = new Set(leafNames(t.children[0]));
        if ([...target].every((x) => firstLeaves.has(x))) t.children.reverse();
        return t;
      }
    }
  }
  return null;
}

/**
 * 中点定根：在两个最远叶子之间路径的中点处定根。
 * 没有分支长度（全为 0）的树按“经过的分支数”计算中点；
 * 中点恰好落在内部节点上时，直接以该节点为根（不会把某个叶子单独放到根的一侧）。
 */
export function rootAtMidpoint(root: TNode): TNode {
  const g = toGraph(root);
  const leaves = g.filter((x) => x.adj.length === 1 || (x.name !== undefined && x.adj.length <= 1));
  if (leaves.length < 2) return cloneTree(root);
  const hasLengths = g.some((x) => x.adj.some((e) => e.len > 0));
  const w = (len: number) => (hasLengths ? len : 1);
  const farthest = (start: number) => {
    const dist = new Map<number, number>([[start, 0]]);
    const prev = new Map<number, number>();
    const stack = [start];
    while (stack.length) {
      const x = stack.pop()!;
      for (const e of g[x].adj) {
        if (dist.has(e.to)) continue;
        dist.set(e.to, dist.get(x)! + w(e.len));
        prev.set(e.to, x);
        stack.push(e.to);
      }
    }
    let best = start;
    let bd = -1;
    for (const l of leaves) {
      const d = dist.get(l.id) ?? -1;
      if (d > bd) {
        bd = d;
        best = l.id;
      }
    }
    return { best, bd, prev, dist };
  };
  const a = farthest(leaves[0].id).best;
  const { best: b, bd: total, prev, dist } = farthest(a);
  if (total <= 0) return cloneTree(root);
  const half = total / 2;
  const eps = total * 1e-9;
  // 从 b 沿着 prev 往回走到 a
  let x = b;
  while (prev.has(x)) {
    const p = prev.get(x)!;
    const dx = dist.get(x)!;
    const dp = dist.get(p)!;
    if (dp <= half + eps && dx >= half - eps) {
      // 中点在节点上：以该节点为根（多分叉根）
      const at = Math.abs(dp - half) <= eps ? p : Math.abs(dx - half) <= eps ? x : -1;
      if (at >= 0 && g[at].adj.length > 1) return buildRooted(g, at, -1, undefined);
      const e = g[p].adj.find((y) => y.to === x)!;
      const span = dx - dp;
      const frac = span > 0 ? (half - dp) / span : 0.5;
      return rootOnEdge(g, p, x, e.len, frac);
    }
    x = p;
  }
  return cloneTree(root);
}

/** 按叶子数排序子节点（“梯形化”）。 */
export function ladderize(root: TNode, direction: 'up' | 'down'): void {
  const count = new Map<TNode, number>();
  const rec = (n: TNode): number => {
    if (!n.children.length) {
      count.set(n, 1);
      return 1;
    }
    let s = 0;
    for (const c of n.children) s += rec(c);
    count.set(n, s);
    return s;
  };
  rec(root);
  const sortRec = (n: TNode) => {
    n.children.sort((a, b) =>
      direction === 'up' ? count.get(a)! - count.get(b)! : count.get(b)! - count.get(a)!,
    );
    n.children.forEach(sortRec);
  };
  sortRec(root);
}

/** 两棵树的拓扑是否相同（按无根划分比较）。用于测试和“这两棵树是否一样”的解释。 */
export function sameTopology(a: TNode, b: TNode): boolean {
  const na = leafNames(a).sort();
  const nb = leafNames(b).sort();
  if (na.join('\n') !== nb.join('\n')) return false;
  const sa = [...collectSplits(a).keys()].sort();
  const sb = [...collectSplits(b).keys()].sort();
  return sa.join('\u0002') === sb.join('\u0002');
}

/** Robinson–Foulds 距离 */
export function rfDistance(a: TNode, b: TNode): number {
  const sa = new Set(collectSplits(a).keys());
  const sb = new Set(collectSplits(b).keys());
  let d = 0;
  for (const k of sa) if (!sb.has(k)) d++;
  for (const k of sb) if (!sa.has(k)) d++;
  return d;
}

/** 只保留指定物种，去掉只剩一个孩子的节点（分支长度相加） */
export function pruneTree(root: TNode, keep: Set<string>): TNode | null {
  const rec = (n: TNode): TNode | null => {
    if (!n.children.length) return keep.has(n.name ?? '') ? { ...n, children: [] } : null;
    const kids = n.children.map(rec).filter((x): x is TNode => x !== null);
    if (kids.length === 0) return null;
    if (kids.length === 1) {
      const only = kids[0];
      return { ...only, length: (only.length ?? 0) + (n.length ?? 0) };
    }
    return { ...n, children: kids };
  };
  return rec(root);
}

export interface TreeComparison {
  commonTaxa: number;
  onlyInA: string[];
  onlyInB: string[];
  rf: number;
  maxRf: number;
  same: boolean;
  /** A 有而 B 没有的分组（每个分组是物种名列表，较小的一侧） */
  cladesOnlyInA: string[][];
  cladesOnlyInB: string[][];
}

/** 比较两棵树（按无根划分）。物种不完全相同时，只比较共有的物种。 */
export function compareTrees(a: TNode, b: TNode): TreeComparison {
  const na = new Set(leafNames(a));
  const nb = new Set(leafNames(b));
  const common = new Set([...na].filter((x) => nb.has(x)));
  const onlyInA = [...na].filter((x) => !nb.has(x)).sort();
  const onlyInB = [...nb].filter((x) => !na.has(x)).sort();
  if (common.size < 4) {
    return { commonTaxa: common.size, onlyInA, onlyInB, rf: 0, maxRf: 0, same: true, cladesOnlyInA: [], cladesOnlyInB: [] };
  }
  const pa = pruneTree(a, common)!;
  const pb = pruneTree(b, common)!;
  const sa = new Set(collectSplits(pa).keys());
  const sb = new Set(collectSplits(pb).keys());
  const all = [...common].sort();
  const smaller = (k: string) => {
    const side = k.split('\n');
    if (side.length <= all.length / 2) return side;
    const s = new Set(side);
    return all.filter((x) => !s.has(x));
  };
  const cladesOnlyInA = [...sa].filter((k) => !sb.has(k)).map(smaller);
  const cladesOnlyInB = [...sb].filter((k) => !sa.has(k)).map(smaller);
  const rf = cladesOnlyInA.length + cladesOnlyInB.length;
  return { commonTaxa: common.size, onlyInA, onlyInB, rf, maxRf: 2 * (common.size - 3), same: rf === 0, cladesOnlyInA, cladesOnlyInB };
}
