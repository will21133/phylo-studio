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

export const MAX_SEQUENCES = 5000;
export const MAX_TOTAL_CHARS = 60_000_000;

const DNA_CHARS = new Set('ACGTUN'.split(''));
const DNA_VALID = /^[ACGTURYKMSWBDHVN\-?]*$/;
const PROTEIN_VALID = /^[ACDEFGHIKLMNPQRSTVWYXBZJUO*\-?]*$/;

/** 读取任意支持格式的序列文件。所有错误都抛出 UserError，消息可直接给用户看。 */
export function parseSequenceFile(rawText: string): ParsedFile {
  if (typeof rawText !== 'string') throw new UserError('文件内容无法读取。');
  const text = rawText.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  if (text.length > MAX_TOTAL_CHARS) {
    throw new UserError('文件太大（超过 6000 万字符）。请先拆分数据，或只保留需要分析的序列。');
  }
  const firstLine = text.split('\n').find((l) => l.trim() !== '')?.trim() ?? '';
  if (!firstLine) throw new UserError('文件是空的。');

  let format: ParsedFile['format'];
  let raw: Seq[];
  if (firstLine.startsWith('>')) {
    format = 'FASTA';
    raw = parseFasta(text);
  } else if (/^#nexus/i.test(firstLine)) {
    format = 'NEXUS';
    raw = parseNexus(text);
  } else if (/^#mega/i.test(firstLine)) {
    format = 'MEGA';
    raw = parseMega(text);
  } else if (/^\d+\s+\d+/.test(firstLine)) {
    format = 'PHYLIP';
    raw = parsePhylip(text);
  } else {
    throw new UserError(
      '无法识别文件格式。目前支持 FASTA（以 > 开头）、PHYLIP、NEXUS 和 MEGA (.meg) 格式。',
    );
  }
  return finalize(format, raw);
}

function finalize(format: ParsedFile['format'], raw: Seq[]): ParsedFile {
  const warnings: string[] = [];
  if (raw.length === 0) throw new UserError('文件里没有找到任何序列。');
  if (raw.length > MAX_SEQUENCES) {
    throw new UserError(`序列太多（${raw.length} 条）。目前最多支持 ${MAX_SEQUENCES} 条。`);
  }

  // 清理序列字符
  const cleaned: Seq[] = raw.map((s, i) => {
    let name = s.name.replace(/[\t\n]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!name) {
      name = `未命名_${i + 1}`;
      warnings.push(`第 ${i + 1} 条序列没有名字，已命名为“${name}”。`);
    }
    let seq = s.seq.replace(/[\s\d]/g, '').toUpperCase().replace(/\./g, '-');
    if (seq.endsWith('*')) seq = seq.replace(/\*+$/, '');
    return { name, seq };
  });

  for (const s of cleaned) {
    if (s.seq.replace(/[-?]/g, '').length === 0) {
      throw new UserError(`序列“${s.name}”是空的（没有任何碱基或氨基酸）。请删除它或检查文件。`);
    }
  }

  // 判断类型
  let dnaCount = 0;
  let total = 0;
  for (const s of cleaned) {
    for (const c of s.seq) {
      if (c === '-' || c === '?') continue;
      total++;
      if (DNA_CHARS.has(c)) dnaCount++;
    }
  }
  const type: SeqType = total > 0 && dnaCount / total >= 0.9 ? 'dna' : 'protein';

  for (const s of cleaned) {
    if (type === 'dna') s.seq = s.seq.replace(/U/g, 'T');
    const ok = type === 'dna' ? DNA_VALID : PROTEIN_VALID;
    if (!ok.test(s.seq)) {
      const bad = [...s.seq].find((c) => !ok.test(c)) ?? '?';
      const kind = type === 'dna' ? 'DNA' : '蛋白质';
      throw new UserError(
        `序列“${s.name}”里有不认识的字符“${bad}”（按${kind}序列判断）。请检查文件是否混入了其他内容。`,
      );
    }
  }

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
  if (format === 'PHYLIP' || format === 'NEXUS') {
    // 这两种格式本身就是比对矩阵
  }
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

function parsePhylip(text: string): Seq[] {
  const lines = text.split('\n');
  let idx = lines.findIndex((l) => l.trim() !== '');
  const header = lines[idx].trim().split(/\s+/);
  const n = parseInt(header[0], 10);
  const m = parseInt(header[1], 10);
  if (!(n > 0) || !(m > 0)) throw new UserError('PHYLIP 文件第一行应该是“序列数 位点数”。');
  const body = lines.slice(idx + 1).filter((l) => l.trim() !== '');
  if (body.length < n) {
    throw new UserError(`PHYLIP 文件声明有 ${n} 条序列，但只找到 ${body.length} 行。`);
  }

  const attempt = (strict: boolean): Seq[] | null => {
    const seqs: Seq[] = [];
    for (let i = 0; i < n; i++) {
      const line = body[i];
      if (strict) {
        seqs.push({ name: line.slice(0, 10).trim(), seq: line.slice(10).replace(/\s/g, '') });
      } else {
        const t = line.trim();
        const sp = t.search(/\s/);
        if (sp < 0) return null;
        seqs.push({ name: t.slice(0, sp), seq: t.slice(sp).replace(/\s/g, '') });
      }
    }
    for (let i = n; i < body.length; i++) {
      seqs[(i - n) % n].seq += body[i].replace(/\s/g, '');
    }
    return seqs.every((s) => s.seq.length === m) ? seqs : null;
  };
  const result = attempt(false) ?? attempt(true);
  if (!result) {
    throw new UserError(`PHYLIP 文件里序列长度和声明的 ${m} 个位点对不上，请检查文件。`);
  }
  return result;
}

function parseNexus(text: string): Seq[] {
  const noComments = text.replace(/\[[^\]]*\]/g, '');
  const m = /\bmatrix\b([\s\S]*?);/i.exec(noComments);
  if (!m) throw new UserError('NEXUS 文件里没有找到 MATRIX 数据块。');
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
  return order.map((name) => ({ name, seq: map.get(name)! }));
}

function parseMega(text: string): Seq[] {
  const order: string[] = [];
  const map = new Map<string, string>();
  let inCommand = false;
  let current: string | null = null;
  const lines = text.split('\n');
  for (let i = 1; i < lines.length; i++) {
    let line = lines[i].trim();
    if (!line) continue;
    if (inCommand || line.startsWith('!')) {
      inCommand = !line.includes(';');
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
  return order.map((name) => ({ name, seq: map.get(name)! }));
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
