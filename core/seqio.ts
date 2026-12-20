import { UserError } from './util.ts';

export type SeqType = 'dna' | 'protein';

export interface Seq {
  name: string;
  seq: string;
}

export interface ParsedFile {
  format: 'FASTA' | 'PHYLIP' | 'NEXUS' | 'MEGA';
  sequences: Seq[];
  type: SeqType;
  aligned: boolean;
  warnings: string[];
}

export interface ParseOptions {
  /** 指定数据类型，不做自动判断 */
  type?: SeqType;
}

export const MAX_SEQUENCES = 5000;
export const MAX_TOTAL_CHARS = 60_000_000;

/** 解析器的原始结果：序列和文件里声明的特殊符号 */
interface RawParse {
  seqs: Seq[];
  /** 匹配字符：表示“与第一条序列相同” */
  matchChar?: string;
  /** 匹配字符不是文件声明的，而是按格式惯例推断的（MEGA 默认“.”） */
  matchCharInferred?: boolean;
  gapChar?: string;
  missingChar?: string;
  declaredType?: SeqType;
}

const ACGTU = new Set('ACGTU'.split(''));
/** 完整的 IUPAC 核苷酸符号 */
const NUC_IUPAC = new Set('ACGTURYKMSWBDHVN'.split(''));
const DNA_VALID = /^[ACGTURYKMSWBDHVN\-?]*$/;
const PROTEIN_VALID = /^[ACDEFGHIKLMNPQRSTVWYXBZJUO*\-?]*$/;

export const typeLabel = (t: SeqType) => (t === 'dna' ? 'DNA' : '蛋白质');

/** 读取任意支持格式的序列文件。所有错误都抛出 UserError，消息可直接给用户看。 */
export function parseSequenceFile(rawText: string, opts: ParseOptions = {}): ParsedFile {
  if (typeof rawText !== 'string') throw new UserError('文件内容无法读取。');
  const text = rawText.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  if (text.length > MAX_TOTAL_CHARS) {
    throw new UserError('文件太大（超过 6000 万字符）。请先拆分数据，或只保留需要分析的序列。');
  }
  const firstLine = text.split('\n').find((l) => l.trim() !== '')?.trim() ?? '';
  if (!firstLine) throw new UserError('文件是空的。');

  let format: ParsedFile['format'];
  let raw: RawParse;
  if (firstLine.startsWith('>')) {
    format = 'FASTA';
    raw = { seqs: parseFasta(text) };
  } else if (/^#nexus/i.test(firstLine)) {
    format = 'NEXUS';
    raw = parseNexus(text);
  } else if (/^#mega/i.test(firstLine)) {
    format = 'MEGA';
    raw = parseMega(text);
  } else if (/^\d+\s+\d+/.test(firstLine)) {
    format = 'PHYLIP';
    raw = { seqs: parsePhylip(text) };
  } else {
    throw new UserError(
      '无法识别文件格式。目前支持 FASTA（以 > 开头）、PHYLIP、NEXUS 和 MEGA (.meg) 格式。',
    );
  }
  return finalize(format, raw, opts);
}

const isSymbol = (c: string | undefined): c is string => !!c && c.length === 1 && !/[A-Za-z0-9\s]/.test(c);

/** 把“与第一条序列相同”的匹配字符换成第一条序列同一列的字符 */
function resolveMatchChar(seqs: Seq[], mc: string) {
  const ref = seqs[0].seq;
  if (ref.includes(mc)) {
    throw new UserError(`第一条序列“${seqs[0].name}”里有匹配字符“${mc}”。匹配字符表示“与第一条序列相同”，第一条序列必须写出完整的碱基或氨基酸。`);
  }
  for (let i = 1; i < seqs.length; i++) {
    const s = seqs[i];
    if (!s.seq.includes(mc)) continue;
    let out = '';
    for (let j = 0; j < s.seq.length; j++) {
      const c = s.seq[j];
      if (c !== mc) out += c;
      else if (j < ref.length) out += ref[j];
      else throw new UserError(`序列“${s.name}”第 ${j + 1} 位是匹配字符“${mc}”，但第一条序列没有这么长，无法确定对应的字符。`);
    }
    s.seq = out;
  }
}

interface Composition {
  total: number;
  acgtu: number;
  n: number;
  nonNuc: number;
}

function composition(seq: string): Composition {
  const r: Composition = { total: 0, acgtu: 0, n: 0, nonNuc: 0 };
  for (const c of seq) {
    if (c === '-' || c === '?' || c === '*') continue;
    r.total++;
    if (ACGTU.has(c)) r.acgtu++;
    else if (c === 'N') r.n++;
    else if (!NUC_IUPAC.has(c)) r.nonNuc++;
  }
  return r;
}

/**
 * 像不像核酸：A/C/G/T/U/N 占绝大多数；或者全部字符都是 IUPAC 核苷酸符号（含 R Y K M S W B D H V 等模糊碱基）
 * 且 A/C/G/T/U 占比不太低。蛋白质几乎总会含有 E F I L P Q 等核苷酸符号以外的字母。
 */
function looksNucleotide(c: Composition): boolean {
  if (c.total === 0) return false;
  return (c.acgtu + c.n) / c.total >= 0.9 || (c.nonNuc === 0 && c.acgtu / c.total >= 0.4);
}

const quoteList = (names: string[], max = 5) => names.slice(0, max).map((x) => `“${x}”`).join('、') + (names.length > max ? ` 等 ${names.length} 条` : '');

/** 按指定类型检查并规范化序列（DNA 的 U 转为 T）。字符不合法时抛出 UserError。 */
export function normalizeForType(seqs: Seq[], type: SeqType): Seq[] {
  const ok = type === 'dna' ? DNA_VALID : PROTEIN_VALID;
  return seqs.map((s) => {
    const seq = type === 'dna' ? s.seq.replace(/U/g, 'T') : s.seq;
    if (!ok.test(seq)) {
      const bad = [...seq].find((c) => !ok.test(c)) ?? '?';
      throw new UserError(
        `序列“${s.name}”里有不认识的字符“${bad}”（按${typeLabel(type)}序列判断）。请检查文件是否混入了其他内容。`,
      );
    }
    return { name: s.name, seq };
  });
}

function finalize(format: ParsedFile['format'], raw: RawParse, opts: ParseOptions): ParsedFile {
  const warnings: string[] = [];
  if (raw.seqs.length === 0) throw new UserError('文件里没有找到任何序列。');
  if (raw.seqs.length > MAX_SEQUENCES) {
    throw new UserError(`序列太多（${raw.seqs.length} 条）。目前最多支持 ${MAX_SEQUENCES} 条。`);
  }

  // 名字和空白
  let cleaned: Seq[] = raw.seqs.map((s, i) => {
    let name = s.name.replace(/[\t\n]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!name) {
      name = `未命名_${i + 1}`;
      warnings.push(`第 ${i + 1} 条序列没有名字，已命名为“${name}”。`);
    }
    return { name, seq: s.seq.replace(/[\s\d]/g, '') };
  });

  // 文件声明的特殊符号
  const gap = isSymbol(raw.gapChar) ? raw.gapChar : undefined;
  const missing = isSymbol(raw.missingChar) ? raw.missingChar : undefined;
  let match = isSymbol(raw.matchChar) && raw.matchChar !== gap && raw.matchChar !== missing ? raw.matchChar : undefined;
  // 推断出的匹配字符出现在第一条序列里：说明文件并不是这样用它的（如把“.”当缺口），按下面的“.”规则处理
  if (match && raw.matchCharInferred && cleaned[0].seq.includes(match)) match = undefined;
  if (match) resolveMatchChar(cleaned, match);
  if (gap && gap !== '-') for (const s of cleaned) s.seq = s.seq.split(gap).join('-');
  if (missing && missing !== '?') for (const s of cleaned) s.seq = s.seq.split(missing).join('?');

  // 没有声明含义的“.”：按惯例当作缺口，但提示用户
  let dotSeqs = 0;
  for (const s of cleaned) {
    s.seq = s.seq.toUpperCase();
    if (s.seq.includes('.')) {
      dotSeqs++;
      s.seq = s.seq.replace(/\./g, '-');
    }
    if (s.seq.endsWith('*')) s.seq = s.seq.replace(/\*+$/, '');
  }
  if (dotSeqs) {
    warnings.push(
      `有 ${dotSeqs} 条序列里的“.”已按缺口（-）处理。如果“.”表示“与第一条序列相同”，请在 NEXUS 文件的 FORMAT 中声明 MATCHCHAR=.，或在 MEGA 文件中声明 Identical=.，再重新导入。`,
    );
  }

  for (const s of cleaned) {
    if (s.seq.replace(/[-?]/g, '').length === 0) {
      throw new UserError(`序列“${s.name}”是空的（没有任何碱基或氨基酸）。请删除它或检查文件。`);
    }
  }

  // 判断类型：用户指定 > 文件声明（内容相符时）> 自动判断
  const comps = cleaned.map((s) => composition(s.seq));
  const all = comps.reduce((a, c) => ({ total: a.total + c.total, acgtu: a.acgtu + c.acgtu, n: a.n + c.n, nonNuc: a.nonNuc + c.nonNuc }), { total: 0, acgtu: 0, n: 0, nonNuc: 0 });
  const detected: SeqType = looksNucleotide(all) ? 'dna' : 'protein';
  let type: SeqType;
  if (opts.type) {
    if (opts.type !== 'dna' && opts.type !== 'protein') throw new UserError('数据类型只能是 DNA 或蛋白质。');
    type = opts.type;
  } else if (raw.declaredType && raw.declaredType !== detected) {
    const valid = raw.declaredType === 'dna' ? DNA_VALID : PROTEIN_VALID;
    if (cleaned.every((s) => valid.test(raw.declaredType === 'dna' ? s.seq.replace(/U/g, 'T') : s.seq))) type = raw.declaredType;
    else {
      type = detected;
      warnings.push(`文件声明的数据类型是${typeLabel(raw.declaredType)}，但内容不符，已按${typeLabel(detected)}读取。`);
    }
  } else type = raw.declaredType ?? detected;

  // 混有不同类型的序列
  const nucLike = cleaned.map((_, i) => comps[i].total >= 8 && looksNucleotide(comps[i]));
  const protLike = cleaned.map((_, i) => comps[i].total >= 8 && comps[i].nonNuc > 0 && !looksNucleotide(comps[i]));
  const dnaNames = cleaned.filter((_, i) => nucLike[i]).map((s) => s.name);
  const protNames = cleaned.filter((_, i) => protLike[i]).map((s) => s.name);
  if (dnaNames.length && protNames.length) {
    if (type === 'dna' && !opts.type) {
      const invalid = cleaned.filter((s, i) => protLike[i] && !DNA_VALID.test(s.seq.replace(/U/g, 'T'))).map((s) => s.name);
      if (invalid.length) {
        throw new UserError(`文件里混有不同类型的序列：${quoteList(invalid)}看起来是蛋白质，其余是 DNA。请删除这些序列，或把 DNA 和蛋白质分开导入。`);
      }
    }
    warnings.push(
      `文件里可能混有 DNA 和蛋白质序列：${quoteList(dnaNames)}看起来是 DNA，${quoteList(protNames)}看起来是蛋白质。已全部按${typeLabel(type)}读取；请检查文件，必要时分开导入，或在序列页修改数据类型。`,
    );
  }
  cleaned = normalizeForType(cleaned, type);

  // 重名处理
  const seen = new Map<string, number>();
  for (const s of cleaned) {
    const base = s.name;
    const n = seen.get(base) ?? 0;
    if (n > 0) {
      let candidate = `${base} (${n + 1})`;
      let k = n + 1;
      while (seen.has(candidate)) candidate = `${base} (${++k})`;
      warnings.push(`有重复的序列名“${base}”，第 ${n + 1} 个已改名为“${candidate}”。`);
      s.name = candidate;
      seen.set(candidate, 1);
    }
    seen.set(base, n + 1);
  }

  const lengths = new Set(cleaned.map((s) => s.seq.length));
  const aligned = cleaned.length > 1 && lengths.size === 1;
  return { format, sequences: cleaned, type, aligned, warnings };
}

function parseFasta(text: string): Seq[] {
  const out: Seq[] = [];
  let cur: Seq | null = null;
  const chunks: string[] = [];
  const flush = () => {
    if (cur) {
      cur.seq = chunks.join('');
      out.push(cur);
    }
    chunks.length = 0;
  };
  for (const line of text.split('\n')) {
    if (line.startsWith('>')) {
      flush();
      cur = { name: line.slice(1).trim(), seq: '' };
    } else if (line.startsWith(';')) {
      continue; // 注释
    } else if (cur) {
      chunks.push(line.trim());
    } else if (line.trim() !== '') {
      throw new UserError('FASTA 文件格式不对：第一条序列前面有多余的内容。');
    }
  }
  flush();
  return out;
}

function tokenize(line: string): string[] {
  const tokens: string[] = [];
  const re = /'((?:[^']|'')*)'|"([^"]*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) {
    if (m[1] !== undefined) tokens.push(m[1].replace(/''/g, "'"));
    else if (m[2] !== undefined) tokens.push(m[2]);
    else tokens.push(m[3]);
  }
  return tokens;
}

/** 读取“键=值”形式的设置（NEXUS FORMAT、MEGA !Format），键统一为小写 */
function keyValues(s: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /([A-Za-z]+)\s*=\s*(?:'([^']*)'|"([^"]*)"|([^\s;]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.set(m[1].toLowerCase(), m[2] ?? m[3] ?? m[4] ?? '');
  return out;
}

function parsePhylip(text: string): Seq[] {
  const lines = text.split('\n');
  const idx = lines.findIndex((l) => l.trim() !== '');
  const header = lines[idx].trim().split(/\s+/);
  const n = parseInt(header[0], 10);
  const m = parseInt(header[1], 10);
  if (!(n > 0) || !(m > 0)) throw new UserError('PHYLIP 文件第一行应该是“序列数 位点数”。');
  const body = lines.slice(idx + 1).filter((l) => l.trim() !== '');
  if (body.length < n) {
    throw new UserError(`PHYLIP 文件声明有 ${n} 条序列，但只找到 ${body.length} 行。`);
  }
  const clean = (s: string) => s.replace(/\s/g, '');
  // 严格格式：名字固定占前 10 个字符；宽松格式：名字到第一个空白为止
  const head = (line: string, strict: boolean): Seq | null => {
    if (strict) return { name: line.slice(0, 10).trim(), seq: clean(line.slice(10)) };
    const t = line.trim();
    const sp = t.search(/\s/);
    return sp < 0 ? null : { name: t.slice(0, sp), seq: clean(t.slice(sp)) };
  };

  // 交错格式：前 n 行带名字，之后各块依次续接
  const interleaved = (strict: boolean): Seq[] | null => {
    const seqs: Seq[] = [];
    for (let i = 0; i < n; i++) {
      const h = head(body[i], strict);
      if (!h) return null;
      seqs.push(h);
    }
    for (let i = n; i < body.length; i++) seqs[(i - n) % n].seq += clean(body[i]);
    return seqs.every((s) => s.seq.length === m) ? seqs : null;
  };
  // 顺序格式：每条序列可以折成多行，用声明的位点数确定在哪里结束
  const sequential = (strict: boolean): Seq[] | null => {
    const seqs: Seq[] = [];
    let k = 0;
    for (let i = 0; i < n; i++) {
      if (k >= body.length) return null;
      const h = head(body[k++], strict);
      if (!h) return null;
      while (h.seq.length < m && k < body.length) h.seq += clean(body[k++]);
      if (h.seq.length !== m) return null;
      seqs.push(h);
    }
    return k === body.length ? seqs : null;
  };

  const candidates = [interleaved(false), sequential(false), interleaved(true), sequential(true)].filter((x): x is Seq[] => !!x);
  const result = candidates.find((c) => new Set(c.map((s) => s.name)).size === c.length) ?? candidates[0];
  if (!result) {
    throw new UserError(`PHYLIP 文件里序列长度和声明的 ${m} 个位点对不上（已按顺序和交错两种排列尝试），请检查文件。`);
  }
  return result;
}

function nexusType(dt: string | undefined): SeqType | undefined {
  const d = dt?.toLowerCase();
  if (d === 'dna' || d === 'rna' || d === 'nucleotide') return 'dna';
  if (d === 'protein') return 'protein';
  return undefined;
}

function parseNexus(text: string): RawParse {
  const noComments = text.replace(/\[[^\]]*\]/g, '');
  const m = /\bmatrix\b([\s\S]*?);/i.exec(noComments);
  if (!m) throw new UserError('NEXUS 文件里没有找到 MATRIX 数据块。');
  // MATRIX 之前最后一个 FORMAT 命令
  const formats = [...noComments.slice(0, m.index).matchAll(/\bformat\b([^;]*);/gi)];
  const fmt = keyValues(formats.at(-1)?.[1] ?? '');
  const order: string[] = [];
  const map = new Map<string, string>();
  for (const line of m[1].split('\n')) {
    const t = tokenize(line.trim());
    if (t.length < 2) continue;
    const name = t[0];
    const seq = t.slice(1).join('');
    if (!map.has(name)) {
      order.push(name);
      map.set(name, seq);
    } else {
      map.set(name, map.get(name) + seq);
    }
  }
  return {
    seqs: order.map((name) => ({ name, seq: map.get(name)! })),
    matchChar: fmt.get('matchchar'),
    gapChar: fmt.get('gap'),
    missingChar: fmt.get('missing'),
    declaredType: nexusType(fmt.get('datatype')),
  };
}

function parseMega(text: string): RawParse {
  const order: string[] = [];
  const map = new Map<string, string>();
  const commands: string[] = [];
  let cmd: string | null = null;
  let current: string | null = null;
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.trim() !== '') + 1; // 跳过 #mega
  for (let i = start; i < lines.length; i++) {
    let line = lines[i].trim();
    if (!line) continue;
    if (cmd !== null || line.startsWith('!')) {
      cmd = (cmd === null ? '' : cmd + ' ') + line;
      if (line.includes(';')) {
        commands.push(cmd);
        cmd = null;
      }
      continue;
    }
    if (line.startsWith('#')) {
      line = line.slice(1);
      const sp = line.search(/\s/);
      const name = (sp < 0 ? line : line.slice(0, sp)).replace(/_/g, ' ').trim();
      const seq = sp < 0 ? '' : line.slice(sp);
      current = name;
      if (!map.has(name)) {
        order.push(name);
        map.set(name, '');
      }
      map.set(name, map.get(name) + seq.replace(/\s/g, ''));
    } else if (current) {
      map.set(current, map.get(current) + line.replace(/\s/g, ''));
    }
  }
  const fmt = keyValues(commands.find((c) => /^!\s*format\b/i.test(c)) ?? '');
  const dt = fmt.get('datatype')?.toLowerCase();
  if (dt === 'distance') throw new UserError('这是 MEGA 距离矩阵文件，不是序列文件。请导入序列（FASTA、PHYLIP、NEXUS 或 MEGA 序列文件）。');
  const gapChar = fmt.get('indel') ?? fmt.get('gap');
  const missingChar = fmt.get('missing');
  // MEGA 惯例用“.”表示与第一条序列相同；声明了 Identical/MatchChar 时以声明为准
  let matchChar = fmt.get('identical') ?? fmt.get('matchchar');
  let matchCharInferred = false;
  if (matchChar === undefined && gapChar !== '.' && missingChar !== '.') {
    matchChar = '.';
    matchCharInferred = true;
  }
  return {
    seqs: order.map((name) => ({ name, seq: map.get(name)! })),
    matchChar,
    matchCharInferred,
    gapChar,
    missingChar,
    declaredType: dt === 'nucleotide' || dt === 'dna' || dt === 'rna' ? 'dna' : dt === 'protein' ? 'protein' : undefined,
  };
}

export function toFasta(seqs: Seq[], width = 70): string {
  const out: string[] = [];
  for (const s of seqs) {
    out.push('>' + s.name);
    for (let i = 0; i < s.seq.length; i += width) out.push(s.seq.slice(i, i + width));
  }
  return out.join('\n') + '\n';
}

/** 计算比对的基本统计 */
export function alignmentStats(seqs: Seq[], type: SeqType) {
  const len = seqs[0]?.seq.length ?? 0;
  let gapCols = 0;
  let variable = 0;
  const valid = type === 'dna' ? /[ACGT]/ : /[ACDEFGHIKLMNPQRSTVWY]/;
  for (let j = 0; j < len; j++) {
    let anyGap = false;
    let first = '';
    let isVar = false;
    for (const s of seqs) {
      const c = s.seq[j];
      if (c === '-' || c === '?') anyGap = true;
      if (!valid.test(c)) continue;
      if (!first) first = c;
      else if (c !== first) isVar = true;
    }
    if (anyGap) gapCols++;
    if (isVar) variable++;
  }
  return { length: len, gapColumns: gapCols, variableSites: variable };
}
