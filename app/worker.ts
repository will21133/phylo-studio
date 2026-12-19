import { parentPort, workerData } from 'node:worker_threads';
import { centerStarAlign } from '../core/align.ts';
import { runNj, type NjInput } from '../core/njbuild.ts';
import type { Seq, SeqType } from '../core/seqio.ts';

/** 在独立线程里跑内置算法，界面和服务器不会被卡住；取消时直接结束线程。 */
const { kind, payload } = workerData as { kind: 'align' | 'nj'; payload: any };
const progress = (fraction: number, message: string) => parentPort!.postMessage({ type: 'progress', fraction, message });

try {
  if (kind === 'align') {
    const { seqs, type } = payload as { seqs: Seq[]; type: SeqType };
    const out = centerStarAlign(seqs, type, (f) => progress(f * 0.98, '内置比对中'));
    parentPort!.postMessage({ type: 'done', result: out });
  } else {
    const out = runNj(payload as NjInput, progress);
    parentPort!.postMessage({ type: 'done', result: out });
  }
} catch (e: any) {
  parentPort!.postMessage({ type: 'error', message: String(e?.message ?? e), user: e?.name === 'UserError' });
}
