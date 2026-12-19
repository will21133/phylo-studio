import { UserError } from './util.ts';
import type { Seq, SeqType } from './seqio.ts';

/**
 * 内置简易比对（备用）：中心星比对 + Gotoh 仿射缺口、两端缺口免罚。
 * 适合小数据集和没有安装 MAFFT 的情况；正式分析推荐 MAFFT。
 */

const AA_ORDER = 'ARNDCQEGHILKMFPSTWYV';
// BLOSUM62
const B62: number[][] = [
  [4, -1, -2, -2, 0, -1, -1, 0, -2, -1, -1, -1, -1, -2, -1, 1, 0, -3, -2, 0],
  [-1, 5, 0, -2, -3, 1, 0, -2, 0, -3, -2, 2, -1, -3, -2, -1, -1, -3, -2, -3],
  [-2, 0, 6, 1, -3, 0, 0, 0, 1, -3, -3, 0, -2, -3, -2, 1, 0, -4, -2, -3],
  [-2, -2, 1, 6, -3, 0, 2, -1, -1, -3, -4, -1, -3, -3, -1, 0, -1, -4, -3, -3],
  [0, -3, -3, -3, 9, -3, -4, -3, -3, -1, -1, -3, -1, -2, -3, -1, -1, -2, -2, -1],
  [-1, 1, 0, 0, -3, 5, 2, -2, 0, -3, -2, 1, 0, -3, -1, 0, -1, -2, -1, -2],
  [-1, 0, 0, 2, -4, 2, 5, -2, 0, -3, -3, 1, -2, -3, -1, 0, -1, -3, -2, -2],
  [0, -2, 0, -1, -3, -2, -2, 6, -2, -4, -4, -2, -3, -3, -2, 0, -2, -2, -3, -3],
  [-2, 0, 1, -1, -3, 0, 0, -2, 8, -3, -3, -1, -2, -1, -2, -1, -2, -2, 2, -3],
  [-1, -3, -3, -3, -1, -3, -3, -4, -3, 4, 2, -3, 1, 0, -3, -2, -1, -3, -1, 3],
  [-1, -2, -3, -4, -1, -2, -3, -4, -3, 2, 4, -2, 2, 0, -3, -2, -1, -2, -1, 1],
  [-1, 2, 0, -1, -3, 1, 1, -2, -1, -3, -2, 5, -1, -3, -1, 0, -1, -3, -2, -2],
  [-1, -1, -2, -3, -1, 0, -2, -3, -2, 1, 2, -1, 5, 0, -2, -1, -1, -1, -1, 1],
  [-2, -3, -3, -3, -2, -3, -3, -3, -1, 0, 0, -3, 0, 6, -4, -2, -2, 1, 3, -1],
  [-1, -2, -2, -1, -3, -1, -1, -2, -2, -3, -3, -1, -2, -4, 7, -1, -1, -4, -3, -2],
  [1, -1, 1, 0, -1, 0, 0, 0, -1, -2, -2, 0, -1, -2, -1, 4, 1, -3, -2, -2],
  [0, -1, 0, -1, -1, -1, -1, -2, -2, -1, -1, -1, -1, -2, -1, 1, 5, -2, -2, 0],
  [-3, -3, -4, -4, -2, -2, -3, -2, -2, -3, -2, -3, -1, 1, -4, -3, -2, 11, 2, -3],
  [-2, -2, -2, -3, -2, -1, -2, -3, 2, -1, -1, -2, -1, 3, -3, -2, -2, 2, 7, -1],
  [0, -3, -3, -3, -1, -2, -2, -3, -3, 3, 1, -2, 1, -1, -2, -2, 0, -3, -1, 4],
];
export const BLOSUM62 = B62;

function scoreTable(type: SeqType): Int16Array {
  const t = new Int16Array(128 * 128);
  for (let a = 0; a < 128; a++) {
    for (let b = 0; b < 128; b++) {
      const A = String.fromCharCode(a);
      const B = String.fromCharCode(b);
      let s: number;
      if (type === 'dna') {
        if (A === 'N' || B === 'N') s = 0;
        else s = A === B ? 5 : -4;
      } else {
        const i = AA_ORDER.indexOf(A);
        const j = AA_ORDER.indexOf(B);
        s = i >= 0 && j >= 0 ? B62[i][j] : -1;
      }
      t[a * 128 + b] = s;
    }
  }
  return t;
}

export const MAX_DP_CELLS = 40_000_000;
const NEG = -1e15;

/** 两条序列的半全局比对（两端缺口不罚分），返回带缺口的两行 */
export function pairAlign(a: string, b: string, type: SeqType): [string, string] {
  const n = a.length;
  const m = b.length;
  if ((n + 1) * (m + 1) > MAX_DP_CELLS) {
    throw new UserError(
      `序列太长（${n} × ${m}），内置比对器处理不了。请使用 MAFFT 比对（推荐），或导入已经比对好的文件。`,
    );
  }
  const S = scoreTable(type);
  const go = type === 'dna' ? -10 : -11;
  const ge = type === 'dna' ? -1 : -1;
  const W = m + 1;
  const tb = new Uint8Array((n + 1) * W);
  let Mp = new Float64Array(W);
  let Xp = new Float64Array(W);
  let Yp = new Float64Array(W);
  let Mc = new Float64Array(W);
  let Xc = new Float64Array(W);
  let Yc = new Float64Array(W);
  // 第 0 行
  Mp.fill(NEG);
  Xp.fill(NEG);
  Mp[0] = 0;
  for (let j = 0; j <= m; j++) Yp[j] = j === 0 ? NEG : 0;
  let best = NEG;
  let bi = 0;
  let bj = 0;
  let bs = 0; // 0 M, 1 X, 2 Y
  const consider = (v: number, i: number, j: number, s: number) => {
    if (v > best) {
      best = v;
      bi = i;
      bj = j;
      bs = s;
    }
  };
  for (let j = 0; j <= m; j++) {
    consider(Mp[j], 0, j, 0);
    consider(Yp[j], 0, j, 2);
  }
  const ac = new Uint16Array(n);
  const bc = new Uint16Array(m);
  for (let i = 0; i < n; i++) ac[i] = a.charCodeAt(i) & 127;
  for (let j = 0; j < m; j++) bc[j] = b.charCodeAt(j) & 127;

  for (let i = 1; i <= n; i++) {
    Mc[0] = NEG;
    Yc[0] = NEG;
    Xc[0] = 0; // 前端缺口免罚
    const rowBase = ac[i - 1] * 128;
    const tbRow = i * W;
    for (let j = 1; j <= m; j++) {
      // M
      let mv = Mp[j - 1];
      let ms = 0;
      if (Xp[j - 1] > mv) {
        mv = Xp[j - 1];
        ms = 1;
      }
      if (Yp[j - 1] > mv) {
        mv = Yp[j - 1];
        ms = 2;
      }
      Mc[j] = mv + S[rowBase + bc[j - 1]];
      // X：a 的字符对缺口（从上方来）
      let xv = Mp[j] + go;
      let xs = 0;
      if (Xp[j] + ge > xv) {
        xv = Xp[j] + ge;
        xs = 1;
      }
      if (Yp[j] + go > xv) {
        xv = Yp[j] + go;
        xs = 2;
      }
      Xc[j] = xv;
      // Y：缺口对 b 的字符（从左边来）
      let yv = Mc[j - 1] + go;
      let ys = 0;
      if (Yc[j - 1] + ge > yv) {
        yv = Yc[j - 1] + ge;
        ys = 2;
      }
      if (Xc[j - 1] + go > yv) {
        yv = Xc[j - 1] + go;
        ys = 1;
      }
      Yc[j] = yv;
      tb[tbRow + j] = ms | (xs << 2) | (ys << 4);
    }
    // 最后一列（b 已用完，a 剩余部分免罚）
    consider(Mc[m], i, m, 0);
    consider(Xc[m], i, m, 1);
    consider(Yc[m], i, m, 2);
    [Mp, Mc] = [Mc, Mp];
    [Xp, Xc] = [Xc, Xp];
    [Yp, Yc] = [Yc, Yp];
  }
  // 最后一行
  for (let j = 0; j <= m; j++) {
    consider(Mp[j], n, j, 0);
    consider(Xp[j], n, j, 1);
    consider(Yp[j], n, j, 2);
  }

  const ra: string[] = [];
  const rb: string[] = [];
  // 末端剩余
  for (let i = n; i > bi; i--) {
    ra.push(a[i - 1]);
    rb.push('-');
  }
  for (let j = m; j > bj; j--) {
    ra.push('-');
    rb.push(b[j - 1]);
  }
  let i = bi;
  let j = bj;
  let s = bs;
  while (i > 0 && j > 0) {
    const p = tb[i * W + j];
    if (s === 0) {
      ra.push(a[i - 1]);
      rb.push(b[j - 1]);
      s = p & 3;
      i--;
      j--;
    } else if (s === 1) {
      ra.push(a[i - 1]);
      rb.push('-');
      s = (p >> 2) & 3;
      i--;
    } else {
      ra.push('-');
      rb.push(b[j - 1]);
      s = (p >> 4) & 3;
      j--;
    }
  }
  while (i > 0) {
    ra.push(a[i - 1]);
    rb.push('-');
    i--;
  }
  while (j > 0) {
    ra.push('-');
    rb.push(b[j - 1]);
    j--;
  }
  return [ra.reverse().join(''), rb.reverse().join('')];
}

function kmerProfile(s: string, k: number): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i + k <= s.length; i++) {
    const w = s.slice(i, i + k);
    m.set(w, (m.get(w) ?? 0) + 1);
  }
  return m;
}

function kmerSimilarity(a: Map<string, number>, b: Map<string, number>): number {
  let shared = 0;
  let ta = 0;
  let tb = 0;
  for (const v of a.values()) ta += v;
  for (const v of b.values()) tb += v;
  for (const [k, v] of a) {
    const w = b.get(k);
    if (w) shared += Math.min(v, w);
  }
  const denom = Math.min(ta, tb);
  return denom > 0 ? shared / denom : 0;
}

/** 中心星多序列比对 */
export function centerStarAlign(
  seqs: Seq[],
  type: SeqType,
  onProgress?: (fraction: number) => void,
): Seq[] {
  if (seqs.length < 2) return seqs.map((s) => ({ ...s }));
  const raw = seqs.map((s) => s.seq.replace(/[-?]/g, ''));
  const k = type === 'dna' ? 6 : 3;
  const profiles = raw.map((s) => kmerProfile(s, k));
  let center = 0;
  let bestSum = -1;
  for (let i = 0; i < raw.length; i++) {
    let sum = 0;
    for (let j = 0; j < raw.length; j++) if (i !== j) sum += kmerSimilarity(profiles[i], profiles[j]);
    if (sum > bestSum) {
      bestSum = sum;
      center = i;
    }
  }
  const c = raw[center];
  const Lc = c.length;
  // 对每条序列：before[k] = 对在中心第 k 个字符之前的插入；at[k] = 对上中心第 k 个字符的字符
  const parts: { before: string[]; at: string[] }[] = [];
  const G = new Array<number>(Lc + 1).fill(0);
  for (let idx = 0; idx < raw.length; idx++) {
    const before = new Array<string>(Lc + 1).fill('');
    const at = new Array<string>(Lc).fill('-');
    if (idx === center) {
      for (let q = 0; q < Lc; q++) at[q] = c[q];
    } else {
      const [ga, gb] = pairAlign(c, raw[idx], type);
      let pos = 0;
      for (let col = 0; col < ga.length; col++) {
        if (ga[col] === '-') before[pos] += gb[col];
        else {
          at[pos] = gb[col];
          pos++;
        }
      }
      for (let q = 0; q <= Lc; q++) if (before[q].length > G[q]) G[q] = before[q].length;
    }
    parts.push({ before, at });
    onProgress?.((idx + 1) / raw.length);
  }
  return seqs.map((s, idx) => {
    const { before, at } = parts[idx];
    let out = '';
    for (let q = 0; q <= Lc; q++) {
      out += before[q].padEnd(G[q], '-');
      if (q < Lc) out += at[q];
    }
    return { name: s.name, seq: out };
  });
}
