import { UserError } from './util.ts';
import { parseNewick, leafNames, splitKey, type TNode } from './tree.ts';

/** 一组支持度（例如 IQ-TREE 的 SH-aLRT 或 UFBoot）。values：无根划分键 → 0–100 */
export interface SupportSet {
  id: string;
  name: string;
  values: Record<string, number>;
}

// ---------------- 文件读取（Newick / NEXUS） ----------------

/** 引号只在名字开头才算引号（与 parseNewick 一致）；名字中间的撇号（如 St_John's_wort）是名字的一部分 */
const opensQuote = (ch: string, prev: string | undefined) => (ch === "'" || ch === '"') && (prev === undefined || /[\s(),:;=\]]/.test(prev));

/** 按分号切分语句（忽略引号和方括号注释里的分号）。返回的语句不含结尾分号。 */
function splitStatements(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q: string | null = null;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      cur += ch;
      if (ch === q) {
        if (text[i + 1] === q) {
          cur += text[++i];
        } else q = null;
      }
      continue;
    }
    if (depth > 0) {
      cur += ch;
      if (ch === '[') depth++;
      else if (ch === ']') depth--;
      continue;
    }
    if (opensQuote(ch, text[i - 1])) q = ch;
    else if (ch === '[') depth++;
    else if (ch === ';') {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/** 去掉引号外的方括号注释 */
function stripComments(s: string): string {
  let out = '';
  let q: string | null = null;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      out += ch;
      if (ch === q) {
        if (s[i + 1] === q) out += s[++i];
        else q = null;
      }
    } else if (depth > 0) {
      if (ch === '[') depth++;
      else if (ch === ']') depth--;
    } else if (ch === '[') depth++;
    else {
      if (opensQuote(ch, s[i - 1])) q = ch;
      out += ch;
    }
  }
  return out;
}

/** NEXUS 词法：空白和逗号分隔，支持引号（'' 表示一个引号）。逗号本身也作为一个词返回。 */
function nexusTokens(s: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch)) {
      i++;
    } else if (ch === ',') {
      out.push(',');
      i++;
    } else if (ch === "'" || ch === '"') {
      let t = '';
      i++;
      while (i < s.length) {
        if (s[i] === ch) {
          if (s[i + 1] === ch) {
            t += ch;
            i += 2;
            continue;
          }
          i++;
          break;
        }
        t += s[i++];
      }
      out.push(t);
    } else {
      let t = '';
      while (i < s.length && !/[\s,]/.test(s[i])) t += s[i++];
      out.push(t);
    }
  }
  return out;
}

export interface ParsedTreeFile {
  tree: TNode;
  format: 'Newick' | 'NEXUS';
  notes: string[];
}

/** 读取树文件：Newick，或 NEXUS 的 TREES 块（含 TRANSLATE 表）。只取第一棵树。 */
export function parseTreeFile(input: string): ParsedTreeFile {
  const text = String(input ?? '').replace(/^﻿/, '').trim();
  if (!text) throw new UserError('树文件是空的。');
  const notes: string[] = [];
  if (!/^#nexus/i.test(text)) {
    const parts = splitStatements(text).filter((x) => x.trim());
    if (!parts.length) throw new UserError('树文件是空的。');
    if (parts.length > 1) notes.push(`文件中有 ${parts.length} 棵树，只导入了第一棵。`);
    return { tree: parseNewick(parts[0] + ';'), format: 'Newick', notes };
  }
  const stmts = splitStatements(text.replace(/^#nexus/i, ''));
  let inTrees = false;
  const translate = new Map<string, string>();
  const trees: string[] = [];
  for (const raw of stmts) {
    const st = raw.trim();
    const head = /^(\w+)/.exec(stripComments(st).trim())?.[1]?.toLowerCase() ?? '';
    if (head === 'begin') {
      inTrees = /^begin\s+trees$/i.test(stripComments(st).trim());
      continue;
    }
    if (head === 'end' || head === 'endblock') {
      inTrees = false;
      continue;
    }
    if (!inTrees) continue;
    if (head === 'translate') {
      const toks = nexusTokens(stripComments(st).trim().replace(/^translate/i, ''));
      for (let k = 0; k < toks.length; ) {
        if (toks[k] === ',') {
          k++;
          continue;
        }
        const key = toks[k];
        const val = toks[k + 1];
        if (val === undefined || val === ',') throw new UserError(`NEXUS 文件的 TRANSLATE 表格式错误（“${key}”后面缺少名字）。`);
        translate.set(key, val);
        k += 2;
      }
    } else if (head === 'tree' || head === 'utree') {
      // tree [*] 名字 = [&R] (...)
      let q: string | null = null;
      let depth = 0;
      let eq = -1;
      for (let k = 0; k < st.length; k++) {
        const ch = st[k];
        if (q) {
          if (ch === q) q = null;
        } else if (depth) {
          if (ch === '[') depth++;
          else if (ch === ']') depth--;
        } else if (opensQuote(ch, st[k - 1])) q = ch;
        else if (ch === '[') depth++;
        else if (ch === '=') {
          eq = k;
          break;
        }
      }
      if (eq >= 0) trees.push(st.slice(eq + 1));
    }
  }
  if (!trees.length) throw new UserError('NEXUS 文件里没有找到树（TREES 块中的 TREE 语句）。');
  if (trees.length > 1) notes.push(`文件中有 ${trees.length} 棵树，只导入了第一棵。`);
  const tree = parseNewick(trees[0] + ';');
  if (translate.size) {
    const st = [tree];
    while (st.length) {
      const n = st.pop()!;
      if (!n.children.length && n.name !== undefined && translate.has(n.name)) n.name = translate.get(n.name);
      st.push(...n.children);
    }
    const names = leafNames(tree);
    if (new Set(names).size !== names.length) throw new UserError('按 TRANSLATE 表替换后，树里有重复的叶子名称。');
  }
  return { tree, format: 'NEXUS', notes };
}

// ---------------- 支持度 ----------------

const NUM = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;
function num(s: string | undefined): number | undefined {
  if (s === undefined) return undefined;
  const t = s.trim();
  return NUM.test(t) ? parseFloat(t) : undefined;
}

/** 注释属性中可作为支持度的键（按优先顺序），以及显示名 */
const ATTR_KEYS: [string, string][] = [
  ['posterior', '后验概率（posterior）'],
  ['prob', '后验概率（prob）'],
  ['prob(percent)', '后验概率（prob，百分比）'],
  ['support', '支持度（support）'],
  ['bootstrap', '自展值（bootstrap）'],
  ['b', '自展值（NHX B）'],
  ['label', '节点标签（label）'],
];

function labelColumnNames(k: number): string[] {
  if (k === 2) return ['第 1 个值（SH-aLRT）', '第 2 个值（UFBoot）'];
  if (k === 3) return ['第 1 个值（SH-aLRT）', '第 2 个值（aBayes）', '第 3 个值（UFBoot）'];
  return Array.from({ length: k }, (_, j) => `第 ${j + 1} 个值`);
}

export interface SupportExtraction {
  sets: SupportSet[];
  /** 默认显示的那一组 */
  defaultId?: string;
  /** 与读取方式有关的说明（比例换算、超出范围等） */
  notes: string[];
}

/**
 * 从节点标签和 [&...] 注释中读取支持度。
 * - 标签可以是“85.3/95”这样用斜杠分隔的多个值（IQ-TREE：SH-aLRT/UFBoot），每个位置单独成一组；
 * - 比例还是百分比按整组（整棵树）判断：一组里所有值都 ≤ 1 时视为比例并 ×100；
 * - 有多组时默认显示标签的最后一个值（IQ-TREE 约定为 UFBoot）。
 */
export function extractSupports(root: TNode): SupportExtraction {
  const all = leafNames(root).sort();
  const n = all.length;
  const raw = new Map<string, Map<string, number>>(); // 来源 → 划分键 → 原始值
  let labelCols = 0;
  const put = (src: string, key: string, v: number | undefined) => {
    if (v === undefined || !Number.isFinite(v)) return;
    let m = raw.get(src);
    if (!m) raw.set(src, (m = new Map()));
    m.set(key, v);
  };
  const rec = (node: TNode, isRoot: boolean): Set<string> => {
    if (!node.children.length) return new Set([node.name!]);
    const s = new Set<string>();
    for (const c of node.children) for (const x of rec(c, false)) s.add(x);
    if (!isRoot && s.size > 1 && s.size < n - 1) {
      const key = splitKey(s, all);
      if (node.label !== undefined && node.label !== '') {
        const parts = node.label.split('/');
        if (parts.length > 1 || num(parts[0]) !== undefined) {
          labelCols = Math.max(labelCols, parts.length);
          parts.forEach((p, j) => put(`label/${j}`, key, num(p)));
        }
      }
      if (node.attrs) for (const [k] of ATTR_KEYS) put(`attr/${k}`, key, num(node.attrs[k]));
    }
    return s;
  };
  rec(root, true);

  const notes: string[] = [];
  const sets: SupportSet[] = [];
  let dropped = 0;
  const finish = (src: string, name: string, percentOnly = false) => {
    const m = raw.get(src);
    if (!m || !m.size) return;
    const vals = [...m.values()];
    const proportion = !percentOnly && vals.every((v) => v <= 1);
    const values: Record<string, number> = {};
    for (const [k, v] of m) {
      const x = proportion ? v * 100 : v;
      if (x < 0 || x > 100) {
        dropped++;
        continue;
      }
      values[k] = Math.round(x);
    }
    if (!Object.keys(values).length) return;
    // 与已有的一组完全相同（如 MrBayes 的 prob 与 prob(percent)）时不重复列出
    if (sets.some((x) => sameRecord(x.values, values))) return;
    if (proportion && vals.some((v) => v > 0 && v < 1)) notes.push(`${name}是 0–1 之间的比例，已换算为百分数显示。`);
    sets.push({ id: src, name, values });
  };
  const colNames = labelColumnNames(labelCols);
  for (let j = 0; j < labelCols; j++) finish(`label/${j}`, labelCols === 1 ? '节点标签' : colNames[j]);
  const nLabelSets = sets.length;
  for (const [k, name] of ATTR_KEYS) finish(`attr/${k}`, name, k === 'prob(percent)');
  if (dropped) notes.push(`有 ${dropped} 个支持度不在 0–100 范围内，已忽略。`);
  const defaultId = nLabelSets > 0 ? sets[nLabelSets - 1].id : sets[0]?.id;
  return { sets, defaultId, notes };
}

function sameRecord(a: Record<string, number>, b: Record<string, number>): boolean {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => a[k] === b[k]);
}

/** 有多组支持度时，说明当前显示的是哪一组 */
export function supportChoiceNote(sets: { id: string; name: string }[], choiceId: string | undefined): string | null {
  if (sets.length < 2) return null;
  const cur = sets.find((s) => s.id === choiceId) ?? sets[0];
  const labelSets = sets.filter((s) => s.id.startsWith('label/'));
  const what = labelSets.length > 1 ? `节点标签含 ${labelSets.length} 个值（${labelSets.map((s) => s.name.replace(/^第 \d+ 个值（(.*)）$/, '$1')).join('/')}，按 IQ-TREE 约定）` : `文件中有 ${sets.length} 种支持度`;
  return `支持度：${what}，当前显示${cur.name}。`;
}

export const SUPPORT_NOTE_PREFIX = '支持度：';

/** 去掉内部节点的标签和注释属性（支持度单独保存） */
export function stripNodeAnnotations(root: TNode): void {
  const st = [root];
  while (st.length) {
    const n = st.pop()!;
    delete n.label;
    delete n.attrs;
    st.push(...n.children);
  }
}

// ---------------- 物种名与序列名对应 ----------------

export interface TaxaMatch {
  /** 树中名字 → 序列名（只差下划线/空格或大小写，且一一对应） */
  renames: Map<string, string>;
  matched: number;
  onlyInTree: string[];
  onlyInSeqs: string[];
}

const normName = (x: string) => x.normalize('NFC').replace(/[\s_]+/g, ' ').trim().toLowerCase();

export function matchTaxa(treeNames: string[], seqNames: string[]): TaxaMatch {
  const seqSet = new Set(seqNames);
  const treeSet = new Set(treeNames);
  const freeSeqs = seqNames.filter((s) => !treeSet.has(s));
  const pending = treeNames.filter((t) => !seqSet.has(t));
  const bySeq = new Map<string, string[]>();
  for (const s of freeSeqs) {
    const k = normName(s);
    bySeq.set(k, [...(bySeq.get(k) ?? []), s]);
  }
  const treeCount = new Map<string, number>();
  for (const t of pending) treeCount.set(normName(t), (treeCount.get(normName(t)) ?? 0) + 1);
  const renames = new Map<string, string>();
  for (const t of pending) {
    const k = normName(t);
    const c = bySeq.get(k);
    if (c && c.length === 1 && treeCount.get(k) === 1) renames.set(t, c[0]);
  }
  const used = new Set(renames.values());
  const onlyInTree = pending.filter((t) => !renames.has(t));
  const onlyInSeqs = freeSeqs.filter((s) => !used.has(s));
  return { renames, matched: treeNames.length - onlyInTree.length, onlyInTree, onlyInSeqs };
}

const examples = (xs: string[], k = 5) => xs.slice(0, k).map((x) => `“${x}”`).join('、') + (xs.length > k ? ` 等 ${xs.length} 个` : '');

/** 物种名对应情况的说明（给导入结果用） */
export function taxaMatchReport(m: TaxaMatch, nTree: number, nSeq: number): string[] {
  const out: string[] = [];
  if (m.renames.size) {
    const [a, b] = [...m.renames][0];
    out.push(`有 ${m.renames.size} 个物种名与序列名只差下划线/空格或大小写，已改为序列中的名字（例如“${a}”→“${b}”）。`);
  }
  if (m.onlyInTree.length || m.onlyInSeqs.length) {
    const head =
      m.matched === 0
        ? `树中的物种名与序列名完全对不上（树中 ${nTree} 个，序列 ${nSeq} 条）。`
        : `树与序列的物种名不完全一致：共有 ${m.matched} 个，只在树中 ${m.onlyInTree.length} 个，只在序列中 ${m.onlyInSeqs.length} 个。`;
    const parts = [head];
    if (m.onlyInTree.length) parts.push(`只在树中：${examples(m.onlyInTree)}。`);
    if (m.onlyInSeqs.length) parts.push(`只在序列中：${examples(m.onlyInSeqs)}。`);
    out.push(parts.join(''));
  }
  return out;
}

/** 按对应表改叶子名 */
export function renameLeaves(root: TNode, renames: Map<string, string>): void {
  const st = [root];
  while (st.length) {
    const n = st.pop()!;
    if (!n.children.length && n.name !== undefined && renames.has(n.name)) n.name = renames.get(n.name);
    st.push(...n.children);
  }
}
