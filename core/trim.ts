import { UserError } from './util.ts';
import type { Seq } from './seqio.ts';

/** 删除缺口（含 ? 和 N/X 以外的缺失）比例超过 maxGap 的列。maxGap 取 0–1。 */
export function trimGappyColumns(seqs: Seq[], maxGap: number): { sequences: Seq[]; removed: number } {
  if (!(maxGap >= 0 && maxGap < 1)) throw new UserError('缺口比例阈值应在 0% 到 99% 之间。');
  if (seqs.length === 0) throw new UserError('没有比对数据。');
  const L = seqs[0].seq.length;
  const n = seqs.length;
  const keep: boolean[] = new Array(L);
  let kept = 0;
  for (let j = 0; j < L; j++) {
    let gaps = 0;
    for (const s of seqs) {
      const c = s.seq[j];
      if (c === '-' || c === '?') gaps++;
    }
    keep[j] = gaps / n <= maxGap + 1e-12;
    if (keep[j]) kept++;
  }
  if (kept === 0) throw new UserError('按这个阈值，所有列都会被删掉。请调高阈值。');
  const out = seqs.map((s) => {
    let r = '';
    for (let j = 0; j < L; j++) if (keep[j]) r += s.seq[j];
    return { name: s.name, seq: r };
  });
  const empty = out.filter((s) => s.seq.replace(/[-?]/g, '') === '');
  if (empty.length) {
    throw new UserError(`修剪后序列“${empty[0].name}”${empty.length > 1 ? `等 ${empty.length} 条` : ''}变成了全是缺口。请调高阈值，或先删除这些覆盖度很低的序列。`);
  }
  return { sequences: out, removed: L - kept };
}
