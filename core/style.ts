import { UserError } from './util.ts';

export type RootSpec = { mode: 'midpoint' } | { mode: 'outgroup'; taxa: string[] } | { mode: 'asis' };

/**
 * 树图的样式。注意：样式绑定在“物种名 / 一群物种”上，而不是绑定在画面位置上，
 * 所以重新建树、加入新序列之后，样式能自动继承。
 */
export interface TreeStyle {
  layout: 'rectangular' | 'circular';
  branchLengths: 'scaled' | 'cladogram';
  root: RootSpec;
  ladderize: 'none' | 'up' | 'down';
  flipped: string[];
  collapsed: string[];
  colors: Record<string, string>;
  labels: Record<string, string>;
  cladeLabels: Record<string, string>;
  showSupport: boolean;
  supportThreshold: number;
  showBranchLengths: boolean;
  showScale: boolean;
  italic: boolean;
  fontSize: number;
  lineWidth: number;
  width: number;
  rowHeight: number;
  /** 物种名最长显示的字符数，超出部分在图上以“…”代替（0 表示不限）。完整名称仍在选中面板和提示里显示。 */
  maxLabelLength: number;
  /** 按注释表的某一列给物种上色；target=both 时同组的分支也一起上色 */
  colorBy: { column: string; target: 'label' | 'both' } | null;
  /** 物种名右侧显示的色带（注释表的列名） */
  strips: string[];
  legend: boolean;
  /** 注释列中某个值的自定义颜色：列名 → 值 → 颜色 */
  valueColors: Record<string, Record<string, string>>;
  /** 注释列的配色方式（未设置时自动判断） */
  columnKinds: Record<string, 'categorical' | 'numeric'>;
  /** 注释列在色带表头和图例中显示的标题：列名 → 标题（未设置时用原列名） */
  columnTitles: Record<string, string>;
}

/** 注释列的显示标题 */
export const columnTitle = (style: Pick<TreeStyle, 'columnTitles'>, column: string): string => style.columnTitles?.[column] || column;

export function defaultStyle(): TreeStyle {
  return {
    layout: 'rectangular',
    branchLengths: 'scaled',
    root: { mode: 'midpoint' },
    ladderize: 'down',
    flipped: [],
    collapsed: [],
    colors: {},
    labels: {},
    cladeLabels: {},
    showSupport: true,
    supportThreshold: 50,
    showBranchLengths: false,
    showScale: true,
    italic: false,
    fontSize: 13,
    lineWidth: 1.5,
    width: 520,
    rowHeight: 22,
    maxLabelLength: 60,
    colorBy: null,
    strips: [],
    legend: true,
    valueColors: {},
    columnKinds: {},
    columnTitles: {},
  };
}

export type StyleCommand =
  | { op: 'setOption'; key: OptionKey; value: unknown }
  | { op: 'setColor'; key: string; color: string | null }
  | { op: 'setLabel'; name: string; label: string | null }
  | { op: 'setCladeLabel'; key: string; text: string | null }
  | { op: 'setCollapsed'; key: string; value: boolean }
  | { op: 'flip'; key: string }
  | { op: 'setRoot'; root: RootSpec }
  | { op: 'clearColors' }
  | { op: 'setColorBy'; column: string | null; target?: 'label' | 'both' }
  | { op: 'setStrips'; columns: string[] }
  | { op: 'setValueColor'; column: string; value: string; color: string | null }
  | { op: 'setColumnKind'; column: string; kind: 'auto' | 'categorical' | 'numeric' }
  | { op: 'setColumnTitle'; column: string; title: string | null }
  | { op: 'reset' };

export type OptionKey =
  | 'layout'
  | 'branchLengths'
  | 'ladderize'
  | 'showSupport'
  | 'supportThreshold'
  | 'showBranchLengths'
  | 'showScale'
  | 'italic'
  | 'fontSize'
  | 'lineWidth'
  | 'width'
  | 'rowHeight'
  | 'maxLabelLength'
  | 'legend';

const OPTION_RULES: Record<OptionKey, (v: unknown) => boolean> = {
  layout: (v) => v === 'rectangular' || v === 'circular',
  branchLengths: (v) => v === 'scaled' || v === 'cladogram',
  ladderize: (v) => v === 'none' || v === 'up' || v === 'down',
  showSupport: (v) => typeof v === 'boolean',
  supportThreshold: (v) => typeof v === 'number' && v >= 0 && v <= 100,
  showBranchLengths: (v) => typeof v === 'boolean',
  showScale: (v) => typeof v === 'boolean',
  italic: (v) => typeof v === 'boolean',
  fontSize: (v) => typeof v === 'number' && v >= 6 && v <= 48,
  lineWidth: (v) => typeof v === 'number' && v >= 0.25 && v <= 10,
  width: (v) => typeof v === 'number' && v >= 100 && v <= 4000,
  rowHeight: (v) => typeof v === 'number' && v >= 6 && v <= 80,
  maxLabelLength: (v) => typeof v === 'number' && Number.isInteger(v) && (v === 0 || (v >= 10 && v <= 500)),
  legend: (v) => typeof v === 'boolean',
};

const OPTION_HINT: Partial<Record<OptionKey, string>> = {
  layout: 'rectangular 或 circular',
  branchLengths: 'scaled 或 cladogram',
  ladderize: 'none、up 或 down',
  supportThreshold: '0–100 的数字',
  fontSize: '6–48 的数字',
  lineWidth: '0.25–10 的数字',
  width: '100–4000 的数字',
  rowHeight: '6–80 的数字',
  maxLabelLength: '0（不限）或 10–500 的整数',
};
for (const k of ['showSupport', 'showBranchLengths', 'showScale', 'italic', 'legend'] as OptionKey[]) OPTION_HINT[k] = 'true 或 false';

export const OPTION_KEYS = Object.keys(OPTION_RULES) as OptionKey[];

const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const MAX_TEXT = 200;

function checkText(s: unknown, what: string): string {
  if (typeof s !== 'string') throw new UserError(`${what}必须是文字。`);
  const t = s.replace(/[\r\n\t]/g, ' ').trim();
  if (t.length > MAX_TEXT) throw new UserError(`${what}太长了（最多 ${MAX_TEXT} 个字符）。`);
  return t;
}

/** 应用一条样式命令，返回新样式（不修改原对象）。所有输入都会校验。 */
export function applyStyleCommand(style: TreeStyle, cmd: StyleCommand): TreeStyle {
  const s: TreeStyle = JSON.parse(JSON.stringify(style));
  if (!cmd || typeof cmd !== 'object') throw new UserError('无效的操作。');
  switch (cmd.op) {
    case 'setOption': {
      const rule = OPTION_RULES[cmd.key as OptionKey];
      if (!rule) throw new UserError(`不认识的设置项“${String(cmd.key)}”。`);
      if (!rule(cmd.value)) throw new UserError(`设置项“${cmd.key}”的值不合法${OPTION_HINT[cmd.key as OptionKey] ? `，应为 ${OPTION_HINT[cmd.key as OptionKey]}` : ''}（收到 ${JSON.stringify(cmd.value)}）。`);
      (s as any)[cmd.key] = cmd.value;
      return s;
    }
    case 'setColor': {
      checkKey(cmd.key);
      if (cmd.color === null) delete s.colors[cmd.key];
      else {
        if (typeof cmd.color !== 'string' || !COLOR_RE.test(cmd.color)) {
          throw new UserError('颜色格式应为 #RRGGBB，例如 #E4572E。');
        }
        s.colors[cmd.key] = cmd.color.toUpperCase();
      }
      return s;
    }
    case 'setLabel': {
      checkKey(cmd.name);
      if (cmd.label === null || checkText(cmd.label, '名称') === '' || cmd.label.trim() === cmd.name) {
        delete s.labels[cmd.name];
      } else s.labels[cmd.name] = checkText(cmd.label, '名称');
      return s;
    }
    case 'setCladeLabel': {
      checkKey(cmd.key);
      if (cmd.text === null || checkText(cmd.text, '分组标签') === '') delete s.cladeLabels[cmd.key];
      else s.cladeLabels[cmd.key] = checkText(cmd.text, '分组标签');
      return s;
    }
    case 'setCollapsed': {
      checkKey(cmd.key);
      s.collapsed = s.collapsed.filter((k) => k !== cmd.key);
      if (cmd.value) s.collapsed.push(cmd.key);
      return s;
    }
    case 'flip': {
      checkKey(cmd.key);
      if (s.flipped.includes(cmd.key)) s.flipped = s.flipped.filter((k) => k !== cmd.key);
      else s.flipped.push(cmd.key);
      return s;
    }
    case 'setRoot': {
      const r = cmd.root as RootSpec;
      if (!r || (r.mode !== 'midpoint' && r.mode !== 'outgroup' && r.mode !== 'asis')) {
        throw new UserError('定根方式不合法。');
      }
      if (r.mode === 'outgroup') {
        if (!Array.isArray(r.taxa) || r.taxa.length === 0 || !r.taxa.every((x) => typeof x === 'string')) {
          throw new UserError('请指定至少一个外类群物种。');
        }
        s.root = { mode: 'outgroup', taxa: [...new Set(r.taxa)] };
      } else s.root = { mode: r.mode };
      // 换根后分支的“旋转”含义会改变，清空旋转记录
      s.flipped = [];
      return s;
    }
    case 'clearColors':
      s.colors = {};
      return s;
    case 'setColorBy': {
      if (cmd.column === null) s.colorBy = null;
      else {
        if (typeof cmd.column !== 'string' || !cmd.column || cmd.column.length > 200) throw new UserError('请选择表格中的一列。');
        s.colorBy = { column: cmd.column, target: cmd.target === 'label' ? 'label' : 'both' };
      }
      return s;
    }
    case 'setStrips': {
      if (!Array.isArray(cmd.columns) || !cmd.columns.every((c) => typeof c === 'string' && c.length <= 200)) throw new UserError('色带设置不正确。');
      if (cmd.columns.length > 8) throw new UserError('色带最多 8 列。');
      s.strips = [...new Set(cmd.columns)];
      return s;
    }
    case 'setValueColor': {
      if (typeof cmd.column !== 'string' || typeof cmd.value !== 'string') throw new UserError('颜色设置不正确。');
      const m = { ...(s.valueColors[cmd.column] ?? {}) };
      if (cmd.color === null) delete m[cmd.value];
      else {
        if (typeof cmd.color !== 'string' || !COLOR_RE.test(cmd.color)) throw new UserError('颜色格式应为 #RRGGBB，例如 #E4572E。');
        m[cmd.value] = cmd.color.toUpperCase();
      }
      s.valueColors[cmd.column] = m;
      return s;
    }
    case 'setColumnKind': {
      if (typeof cmd.column !== 'string' || !['auto', 'categorical', 'numeric'].includes(cmd.kind)) throw new UserError('配色方式只能是 auto、categorical 或 numeric。');
      const m = { ...s.columnKinds };
      if (cmd.kind === 'auto') delete m[cmd.column];
      else m[cmd.column] = cmd.kind;
      s.columnKinds = m;
      return s;
    }
    case 'setColumnTitle': {
      if (typeof cmd.column !== 'string' || !cmd.column || cmd.column.length > 200) throw new UserError('请选择表格中的一列。');
      const m = { ...(s.columnTitles ?? {}) };
      const t = cmd.title === null ? '' : checkText(cmd.title, '列标题');
      if (!t || t === cmd.column) delete m[cmd.column];
      else m[cmd.column] = t;
      s.columnTitles = m;
      return s;
    }
    case 'reset': {
      const d = defaultStyle();
      d.labels = s.labels; // 改过的名字通常要保留
      d.columnTitles = s.columnTitles ?? {};
      return d;
    }
    default:
      throw new UserError('不认识的操作。');
  }
}

function checkKey(k: unknown) {
  if (typeof k !== 'string' || k.length === 0 || k.length > 200_000) throw new UserError('没有选中有效的分支或物种。');
}

/** 读取用户保存的样式时做一次修复，保证旧版本或损坏的数据也能打开。 */
export function sanitizeStyle(input: unknown): TreeStyle {
  const d = defaultStyle();
  if (!input || typeof input !== 'object') return d;
  const x = input as Record<string, unknown>;
  for (const k of OPTION_KEYS) if (k in x && OPTION_RULES[k](x[k])) (d as any)[k] = x[k];
  const r = x.root as RootSpec | undefined;
  if (r && (r.mode === 'midpoint' || r.mode === 'asis')) d.root = { mode: r.mode };
  else if (r && r.mode === 'outgroup' && Array.isArray(r.taxa) && r.taxa.every((t) => typeof t === 'string') && r.taxa.length) {
    d.root = { mode: 'outgroup', taxa: r.taxa };
  }
  const strArr = (v: unknown) => (Array.isArray(v) ? v.filter((s) => typeof s === 'string') : []);
  const strMap = (v: unknown, valid?: (s: string) => boolean) => {
    const out: Record<string, string> = {};
    if (v && typeof v === 'object') {
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (typeof val === 'string' && (!valid || valid(val))) out[k] = val;
      }
    }
    return out;
  };
  d.flipped = strArr(x.flipped);
  d.collapsed = strArr(x.collapsed);
  d.colors = strMap(x.colors, (c) => COLOR_RE.test(c));
  d.labels = strMap(x.labels);
  d.cladeLabels = strMap(x.cladeLabels);
  const cb = x.colorBy as TreeStyle['colorBy'];
  if (cb && typeof cb === 'object' && typeof cb.column === 'string') d.colorBy = { column: cb.column, target: cb.target === 'label' ? 'label' : 'both' };
  d.strips = strArr(x.strips).slice(0, 8);
  if (x.valueColors && typeof x.valueColors === 'object') {
    for (const [col, m] of Object.entries(x.valueColors as Record<string, unknown>)) d.valueColors[col] = strMap(m, (c) => COLOR_RE.test(c));
  }
  d.columnKinds = strMap(x.columnKinds, (v) => v === 'categorical' || v === 'numeric') as TreeStyle['columnKinds'];
  d.columnTitles = strMap(x.columnTitles, (v) => v.trim() !== '' && v.length <= MAX_TEXT);
  return d;
}

/** 推荐配色（色盲友好，Okabe–Ito） */
export const PALETTE = ['#E69F00', '#56B4E9', '#009E73', '#D55E00', '#0072B2', '#CC79A7', '#F0E442', '#000000'];
