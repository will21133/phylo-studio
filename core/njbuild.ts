import { UserError, makeRng } from './util.ts';
import type { SeqType } from './seqio.ts';
import {
  encode,
  baseWeights,
  distanceMatrix,
  explainFailure,
  patchMatrix,
  neighborJoining,
  type DistModel,
  type GapMode,
} from './distance.ts';
import { toNewick, collectSplits } from './tree.ts';

export interface NjInput {
  names: string[];
  rows: string[];
  type: SeqType;
  model: DistModel;
  gaps: GapMode;
  bootstrap: number;
  seed: number;
}

export interface NjOutput {
  newick: string;
  supports: Record<string, number>;
  sitesUsed: number;
  warnings: string[];
}

export function validateNjInput(inp: NjInput): void {
  if (inp.names.length < 3) throw new UserError('建树至少需要 3 条序列。');
  const L = inp.rows[0].length;
  if (!inp.rows.every((r) => r.length === L)) {
    throw new UserError('序列还没有比对（长度不一致）。请先运行“比对”。');
  }
  if (inp.type === 'protein' && (inp.model === 'jc69' || inp.model === 'k2p')) {
    throw new UserError('蛋白质序列不能用 JC69 / K2P 模型，请选择 p-距离 或 Poisson。');
  }
  if (inp.type === 'dna' && inp.model === 'poisson') {
    throw new UserError('Poisson 模型用于蛋白质序列，DNA 请选择 p-距离、JC69 或 K2P。');
  }
  if (!Number.isInteger(inp.bootstrap) || inp.bootstrap < 0 || inp.bootstrap > 10000) {
    throw new UserError('自展次数应为 0 到 10000 之间的整数。');
  }
}

export function runNj(
  inp: NjInput,
  onProgress?: (fraction: number, message: string) => void,
  isCancelled?: () => boolean,
): NjOutput {
  validateNjInput(inp);
  const warnings: string[] = [];
  const enc = encode(inp.rows, inp.type);
  const w = baseWeights(enc, inp.gaps);
  let sitesUsed = 0;
  for (const x of w) sitesUsed += x;
  if (sitesUsed === 0) {
    throw new UserError(
      '“完全删除”模式下没有剩下任何位点（每一列都至少有一条序列是缺口）。请改用“成对删除”。',
    );
  }
  onProgress?.(0, '计算距离矩阵');
  const { D, failures } = distanceMatrix(enc, w, inp.model);
  if (failures.length) {
    const first = explainFailure(failures[0], inp.names, inp.model);
    throw new UserError(failures.length > 1 ? `${first}（共有 ${failures.length} 对序列有这个问题）` : first);
  }
  onProgress?.(0.02, '邻接法建树');
  const tree = neighborJoining(inp.names, D);
  const supports: Record<string, number> = {};

  if (inp.bootstrap > 0) {
    const mainSplits = [...collectSplits(tree).keys()];
    const counts = new Map<string, number>(mainSplits.map((k) => [k, 0]));
    const rng = makeRng(inp.seed);
    const validCols: number[] = [];
    for (let j = 0; j < w.length; j++) if (w[j] > 0) validCols.push(j);
    const L = w.length;
    let patched = 0;
    for (let r = 0; r < inp.bootstrap; r++) {
      if (isCancelled?.()) throw new UserError('已取消。');
      const bw = new Float64Array(L);
      for (let k = 0; k < validCols.length; k++) {
        bw[validCols[Math.floor(rng() * validCols.length)]] += 1;
      }
      const { D: bd, failures: bf } = distanceMatrix(enc, bw, inp.model);
      if (bf.length) patched += patchMatrix(bd) > 0 ? 1 : 0;
      const bt = neighborJoining(inp.names, bd);
      for (const k of collectSplits(bt).keys()) {
        if (counts.has(k)) counts.set(k, counts.get(k)! + 1);
      }
      if (r % 5 === 0 || r === inp.bootstrap - 1) {
        onProgress?.(0.02 + 0.98 * ((r + 1) / inp.bootstrap), `自展检验 ${r + 1}/${inp.bootstrap}`);
      }
    }
    for (const [k, c] of counts) supports[k] = Math.round((c / inp.bootstrap) * 100);
    if (patched > 0) {
      warnings.push(
        `${patched} 次自展重复中有序列对的距离无法计算，已用较大的距离值代替。如果这个数量很大，建议换用 p-距离。`,
      );
    }
  }
  onProgress?.(1, '完成');
  return { newick: toNewick(tree), supports, sitesUsed, warnings };
}
