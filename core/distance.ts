import { UserError } from './util.ts';
import type { SeqType } from './seqio.ts';
import type { TNode } from './tree.ts';

export type DistModel = 'p' | 'jc69' | 'k2p' | 'poisson';
export type GapMode = 'pairwise' | 'complete';

export const MODEL_LABEL: Record<DistModel, string> = {
  p: 'p-距离',
  jc69: 'Jukes-Cantor (JC69)',
  k2p: 'Kimura 双参数 (K2P)',
  poisson: 'Poisson 校正',
};

const AA = 'ACDEFGHIKLMNPQRSTVWY';
const INVALID = 255;

/** 把序列编码成数字：DNA A0 C1 G2 T3；蛋白 20 种标准氨基酸 0..19；其他（缺口、模糊碱基）为 255 */
export function encode(rows: string[], type: SeqType): Uint8Array[] {
  const table = new Uint8Array(128).fill(INVALID);
  if (type === 'dna') {
    table['A'.charCodeAt(0)] = 0;
    table['C'.charCodeAt(0)] = 1;
    table['G'.charCodeAt(0)] = 2;
    table['T'.charCodeAt(0)] = 3;
    table['U'.charCodeAt(0)] = 3;
  } else {
    for (let k = 0; k < AA.length; k++) table[AA.charCodeAt(k)] = k;
  }
  return rows.map((r) => {
    const out = new Uint8Array(r.length);
    for (let j = 0; j < r.length; j++) {
      const c = r.charCodeAt(j);
      out[j] = c < 128 ? table[c] : INVALID;
    }
    return out;
  });
}

/** 完全删除模式下：任何一条序列在该列是缺口/模糊，该列权重为 0 */
export function baseWeights(enc: Uint8Array[], gaps: GapMode): Float64Array {
  const L = enc[0]?.length ?? 0;
  const w = new Float64Array(L).fill(1);
  if (gaps === 'complete') {
    for (let j = 0; j < L; j++) {
      for (const r of enc) {
        if (r[j] === INVALID) {
          w[j] = 0;
          break;
        }
      }
    }
  }
  return w;
}

function isTransition(a: number, b: number): boolean {
  // A0 G2 为嘌呤，C1 T3 为嘧啶
  return (a === 0 && b === 2) || (a === 2 && b === 0) || (a === 1 && b === 3) || (a === 3 && b === 1);
}

export interface PairFailure {
  i: number;
  j: number;
  reason: 'no-sites' | 'saturated';
}

/**
 * 计算距离矩阵。返回 n*n 的 Float64Array；无法计算的格子是 NaN，并记录在 failures 里。
 */
export function distanceMatrix(
  enc: Uint8Array[],
  weights: Float64Array,
  model: DistModel,
): { D: Float64Array; failures: PairFailure[] } {
  const n = enc.length;
  const L = weights.length;
  const D = new Float64Array(n * n);
  const failures: PairFailure[] = [];
  for (let i = 0; i < n; i++) {
    const a = enc[i];
    for (let k = i + 1; k < n; k++) {
      const b = enc[k];
      let sites = 0;
      let diff = 0;
      let ts = 0;
      for (let j = 0; j < L; j++) {
        const w = weights[j];
        if (w === 0) continue;
        const x = a[j];
        const y = b[j];
        if (x === INVALID || y === INVALID) continue;
        sites += w;
        if (x !== y) {
          diff += w;
          if (model === 'k2p' && isTransition(x, y)) ts += w;
        }
      }
      let d: number;
      if (sites === 0) {
        d = NaN;
        failures.push({ i, j: k, reason: 'no-sites' });
      } else {
        const p = diff / sites;
        switch (model) {
          case 'p':
            d = p;
            break;
          case 'jc69': {
            const arg = 1 - (4 / 3) * p;
            d = arg > 0 ? -0.75 * Math.log(arg) : NaN;
            break;
          }
          case 'k2p': {
            const P = ts / sites;
            const Q = (diff - ts) / sites;
            const a1 = 1 - 2 * P - Q;
            const a2 = 1 - 2 * Q;
            d = a1 > 0 && a2 > 0 ? -0.5 * Math.log(a1) - 0.25 * Math.log(a2) : NaN;
            break;
          }
          case 'poisson': {
            const arg = 1 - p;
            d = arg > 0 ? -Math.log(arg) : NaN;
            break;
          }
        }
        if (Number.isNaN(d)) failures.push({ i, j: k, reason: 'saturated' });
        else if (d === 0) d = 0; // 去掉 -0
      }
      D[i * n + k] = d;
      D[k * n + i] = d;
    }
  }
  return { D, failures };
}

export function explainFailure(f: PairFailure, names: string[], model: DistModel): string {
  const a = names[f.i];
  const b = names[f.j];
  if (f.reason === 'no-sites') {
    return `序列“${a}”和“${b}”没有任何可以直接比较的位点（重叠部分全是缺口或模糊碱基）。请检查比对，或删除其中覆盖度很低的序列。`;
  }
  return `序列“${a}”和“${b}”差异太大，${MODEL_LABEL[model]} 模型无法给出有效距离。可以改用“p-距离”，或检查这两条序列是否放错了。`;
}

/** 自展重复中出现无法计算的格子时，用矩阵中最大有限值的 1.5 倍代替，保证可以继续。 */
export function patchMatrix(D: Float64Array): number {
  let max = 0;
  let bad = 0;
  for (const v of D) if (Number.isFinite(v) && v > max) max = v;
  const fill = max > 0 ? max * 1.5 : 1;
  for (let k = 0; k < D.length; k++) {
    if (!Number.isFinite(D[k])) {
      D[k] = fill;
      bad++;
    }
  }
  return bad;
}

/**
 * 邻接法（Neighbor-Joining, Saitou & Nei 1987；Studier & Keppler 1988 公式）。
 * 返回以三叉为根的无根树。负分支长度置 0。
 */
export function neighborJoining(names: string[], Din: Float64Array): TNode {
  const n0 = names.length;
  if (n0 < 2) throw new UserError('至少需要 2 条序列才能建树。');
  if (n0 === 2) {
    const d = Din[1];
    return {
      children: [
        { name: names[0], length: d / 2, children: [] },
        { name: names[1], length: d / 2, children: [] },
      ],
    };
  }
  const nodes: TNode[] = names.map((name) => ({ name, children: [] }));
  // 工作矩阵（会不断缩小，用活动索引表示）
  const size = n0;
  const D = new Float64Array(Din);
  const active: number[] = names.map((_, i) => i);
  const r = new Float64Array(size);

  while (active.length > 3) {
    const m = active.length;
    for (const i of active) {
      let s = 0;
      for (const k of active) s += D[i * size + k];
      r[i] = s;
    }
    let bestQ = Infinity;
    let bi = -1;
    let bj = -1;
    for (let x = 0; x < m; x++) {
      const i = active[x];
      for (let y = x + 1; y < m; y++) {
        const j = active[y];
        const q = (m - 2) * D[i * size + j] - r[i] - r[j];
        if (q < bestQ - 1e-12) {
          bestQ = q;
          bi = i;
          bj = j;
        }
      }
    }
    const dij = D[bi * size + bj];
    let li = dij / 2 + (r[bi] - r[bj]) / (2 * (m - 2));
    let lj = dij - li;
    if (li < 0) {
      li = 0;
      lj = Math.max(0, dij);
    } else if (lj < 0) {
      lj = 0;
      li = Math.max(0, dij);
    }
    nodes[bi].length = li;
    nodes[bj].length = lj;
    const u: TNode = { children: [nodes[bi], nodes[bj]] };
    // 新节点放在 bi 的位置
    for (const k of active) {
      if (k === bi || k === bj) continue;
      const duk = (D[bi * size + k] + D[bj * size + k] - dij) / 2;
      D[bi * size + k] = duk;
      D[k * size + bi] = duk;
    }
    D[bi * size + bi] = 0;
    nodes[bi] = u;
    active.splice(active.indexOf(bj), 1);
  }
  const [a, b, c] = active;
  const dab = D[a * size + b];
  const dac = D[a * size + c];
  const dbc = D[b * size + c];
  nodes[a].length = Math.max(0, (dab + dac - dbc) / 2);
  nodes[b].length = Math.max(0, (dab + dbc - dac) / 2);
  nodes[c].length = Math.max(0, (dac + dbc - dab) / 2);
  return { children: [nodes[a], nodes[b], nodes[c]] };
}
