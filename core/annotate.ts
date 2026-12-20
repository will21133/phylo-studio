import { UserError } from './util.ts';

/** 物种注释表：第一列是物种名，其余列是属性（地区、宿主、年份……） */
export interface MetaTable {
  sourceName: string;
  keyColumn: string;
  columns: string[];
  /** 每行：[物种名, 各列值...] */
  rows: string[][];
  importedAt: string;
}

export const MAX_META_ROWS = 100_000;
export const MAX_META_COLUMNS = 60;

/** 解析 CSV / TSV / 分号分隔表格（支持引号、引号内换行、BOM） */
export function parseTable(raw: string): string[][] {
  const text = raw.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const firstLine = text.split('\n', 1)[0] ?? '';
  const counts = { '\t': 0, ',': 0, ';': 0 } as Record<string, number>;
  for (const ch of firstLine) if (ch in counts) counts[ch]++;
  const delim = counts['\t'] > 0 ? '\t' : counts[','] >= counts[';'] ? ',' : ';';
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += c;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === delim) {
      row.push(cell);
      cell = '';
    } else if (c === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.map((r) => r.map((x) => x.trim())).filter((r) => r.some((x) => x !== ''));
}

export function buildMetaTable(raw: string, sourceName: string): MetaTable {
  const rows = parseTable(raw);
  if (rows.length < 2) throw new UserError('表格至少需要一行表头和一行数据。');
  const header = rows[0];
  if (header.length < 2) throw new UserError('表格至少需要两列：第一列物种名，后面是属性。请检查分隔符（逗号、制表符或分号）。');
  if (header.length > MAX_META_COLUMNS + 1) throw new UserError(`列太多了（最多 ${MAX_META_COLUMNS} 列属性）。`);
  if (rows.length - 1 > MAX_META_ROWS) throw new UserError('表格行数太多。');
  const columns = header.slice(1).map((h, i) => h || `列${i + 2}`);
  const seen = new Set<string>();
  for (let i = 0; i < columns.length; i++) {
    let c = columns[i];
    let k = 2;
    while (seen.has(c)) c = `${columns[i]} (${k++})`;
    columns[i] = c;
    seen.add(c);
  }
  const body = rows
    .slice(1)
    .filter((r) => r[0])
    .map((r) => [r[0], ...columns.map((_, i) => r[i + 1] ?? '')]);
  if (!body.length) throw new UserError('表格第一列（物种名）是空的。');
  return { sourceName, keyColumn: header[0] || '物种', columns, rows: body, importedAt: new Date().toISOString() };
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/^['"]|['"]$/g, '')
    .replace(/[_\s]+/g, ' ')
    .trim();
/** 名字里所有像 GenBank 登录号的词（任意位置）：“Homo sapiens NC_012920.1” → [“nc_012920”] */
const ACCESSION_G = /(?:^|[^a-z0-9])([a-z]{1,6}_?\d{4,})(?:\.\d+)?(?![a-z0-9])/g;
const accessions = (s: string): string[] => {
  const out: string[] = [];
  const t = s.toLowerCase();
  for (const m of t.matchAll(ACCESSION_G)) out.push(m[1]);
  return out;
};

/**
 * 把表格行匹配到树上的物种名，返回 物种名 → 各列值。
 * labels：用户改过的显示名称（原名 → 显示名）。表格第一列可以写原名、显示名，或名字里任意位置的登录号。
 * unmatchedTaxa 返回显示名称（用户看到的名字），values 仍以原名为键。
 */
export function matchMeta(
  meta: MetaTable,
  taxa: string[],
  labels: Record<string, string> = {},
): { values: Map<string, Record<string, string>>; unmatchedTaxa: string[]; unusedRows: string[] } {
  const byNorm = new Map<string, string[]>();
  const byAcc = new Map<string, string[]>();
  for (const r of meta.rows) {
    byNorm.set(norm(r[0]), r);
    for (const a of accessions(r[0])) if (!byAcc.has(a)) byAcc.set(a, r);
  }
  const used = new Set<string[]>();
  const values = new Map<string, Record<string, string>>();
  const unmatchedTaxa: string[] = [];
  for (const t of taxa) {
    const shown = labels[t];
    const names = shown && shown !== t ? [t, shown] : [t];
    let r: string[] | undefined;
    for (const n of names) if ((r = byNorm.get(norm(n)))) break;
    if (!r) for (const n of names) {
      for (const a of accessions(n)) if ((r = byAcc.get(a))) break;
      if (r) break;
    }
    if (!r) {
      unmatchedTaxa.push(shown || t);
      continue;
    }
    used.add(r);
    const rec: Record<string, string> = {};
    meta.columns.forEach((c, i) => (rec[c] = r[i + 1] ?? ''));
    values.set(t, rec);
  }
  const unusedRows = meta.rows.filter((r) => !used.has(r)).map((r) => r[0]);
  return { values, unmatchedTaxa, unusedRows };
}

// ---------------- 配色 ----------------

export const MISSING_COLOR = '#D4D4D4';
/** 每一列用不同的配色，避免不同列的同色造成误读（第一套为色盲友好的 Okabe–Ito） */
const PALETTES = [
  ['#E69F00', '#56B4E9', '#009E73', '#D55E00', '#0072B2', '#CC79A7', '#8C564B', '#17BECF', '#BCBD22', '#7F7F7F', '#F0E442', '#1B9E77'],
  ['#66C2A5', '#FC8D62', '#8DA0CB', '#E78AC3', '#A6D854', '#FFD92F', '#E5C494', '#B3B3B3', '#1F78B4', '#33A02C', '#FB9A99', '#CAB2D6'],
  ['#1B9E77', '#D95F02', '#7570B3', '#E7298A', '#66A61E', '#E6AB02', '#A6761D', '#666666', '#A6CEE3', '#B2DF8A', '#FDBF6F', '#6A3D9A'],
];
const VIRIDIS = ['#440154', '#3B528B', '#21918C', '#5EC962', '#FDE725'];

export interface ColumnScale {
  column: string;
  kind: 'categorical' | 'numeric';
  /** 分类：值 → 颜色（按出现顺序） */
  categories: { value: string; color: string; count: number }[];
  min: number;
  max: number;
  /** 数值列：数据中出现的最多小数位数（图例两端按同一精度显示） */
  decimals: number;
  color: (value: string | undefined) => string;
}

/** 图例两端的数字：按数据的小数位数统一精度（如 15.3 与 3500.0），很小的数保留两位有效数字 */
export function legendRange(sc: Pick<ColumnScale, 'min' | 'max' | 'decimals'>): [string, string] {
  let d = Math.max(0, Math.min(6, sc.decimals));
  if (d > 0) {
    const small = [sc.min, sc.max].map(Math.abs).filter((x) => x > 0);
    const need = small.length ? Math.max(0, 1 - Math.floor(Math.log10(Math.min(...small)))) : 0;
    d = Math.min(d, Math.max(3, need));
  }
  const f = (v: number) => {
    const t = v.toFixed(d);
    return /^-0(\.0+)?$/.test(t) ? t.slice(1) : t;
  };
  return [f(sc.min), f(sc.max)];
}

function hsl(h: number, s: number, l: number): string {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    const c = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(255 * c)
      .toString(16)
      .padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`.toUpperCase();
}

function lerpColor(stops: string[], t: number): string {
  const x = Math.max(0, Math.min(1, t)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(x));
  const f = x - i;
  const p = (h: string) => [1, 3, 5].map((k) => parseInt(h.slice(k, k + 2), 16));
  const a = p(stops[i]);
  const b = p(stops[i + 1]);
  return '#' + a.map((v, k) => Math.round(v + (b[k] - v) * f).toString(16).padStart(2, '0')).join('').toUpperCase();
}

const isNum = (v: string) => v !== '' && Number.isFinite(Number(v.replace(/,/g, '')));

/** 自动判断：全是数字，且不同的值超过 8 个、或至少 4 个且含小数 → 渐变色；否则按分类配色 */
export function isNumericColumn(values: string[]): boolean {
  const present = values.filter((v) => v !== '');
  if (!present.length || !present.every(isNum)) return false;
  const distinct = new Set(present).size;
  return distinct > 8 || (distinct >= 4 && present.some((v) => !Number.isInteger(Number(v.replace(/,/g, '')))));
}

export function columnScale(
  column: string,
  values: string[],
  overrides: Record<string, string> = {},
  paletteIndex = 0,
  kind: 'auto' | 'categorical' | 'numeric' = 'auto',
): ColumnScale {
  const CATEGORICAL = PALETTES[((paletteIndex % PALETTES.length) + PALETTES.length) % PALETTES.length];
  const present = values.filter((v) => v !== '');
  const distinct = [...new Set(present)];
  const allNum = present.length > 0 && present.every(isNum);
  const numeric = kind === 'numeric' ? allNum && distinct.length > 1 : kind === 'categorical' ? false : isNumericColumn(values);
  if (numeric) {
    const nums = present.map((v) => Number(v.replace(/,/g, '')));
    const min = Math.min(...nums);
    const max = Math.max(...nums);
    let decimals = 0;
    for (const v of present) {
      const m = /\.(\d+)$/.exec(v.replace(/,/g, '').trim());
      if (m) decimals = Math.max(decimals, m[1].length);
      else if (/e/i.test(v)) decimals = Math.max(decimals, 3);
    }
    return {
      column,
      kind: 'numeric',
      categories: [],
      min,
      max,
      decimals,
      color: (v) => (v === undefined || !isNum(v) ? MISSING_COLOR : lerpColor(VIRIDIS, max > min ? (Number(v.replace(/,/g, '')) - min) / (max - min) : 0.5)),
    };
  }
  // 分类：按数值或字母排序，保证每次配色一致
  const sorted = distinct.sort((a, b) => (isNum(a) && isNum(b) ? Number(a) - Number(b) : a.localeCompare(b, 'zh')));
  const counts = new Map<string, number>();
  for (const v of present) counts.set(v, (counts.get(v) ?? 0) + 1);
  const map = new Map<string, string>();
  sorted.forEach((v, i) => map.set(v, overrides[v] ?? (i < CATEGORICAL.length ? CATEGORICAL[i] : hsl((i * 137.508) % 360, 0.55, 0.5))));
  return {
    column,
    kind: 'categorical',
    categories: sorted.map((v) => ({ value: v, color: map.get(v)!, count: counts.get(v) ?? 0 })),
    min: 0,
    max: 0,
    decimals: 0,
    color: (v) => (v === undefined || v === '' ? MISSING_COLOR : (map.get(v) ?? MISSING_COLOR)),
  };
}
