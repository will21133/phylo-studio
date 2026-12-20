import { Worker } from 'node:worker_threads';
import { UserError, newId } from '../core/util.ts';

export type JobStatus = 'running' | 'done' | 'failed' | 'cancelled';

export interface JobInfo {
  id: string;
  projectId: string;
  kind: 'align' | 'build' | 'fetch' | 'trim';
  title: string;
  status: JobStatus;
  progress: number;
  message: string;
  error?: string;
  startedAt: string;
  finishedAt?: string;
  /** 完成后给用户的补充说明（例如没找到的登录号） */
  note?: string;
}

export interface Runner<T> {
  promise: Promise<T>;
  cancel: () => void;
}

type ProgressFn = (fraction: number, message: string) => void;

/** 在工作线程里运行内置算法 */
export function workerRunner<T>(kind: 'align' | 'nj', payload: unknown, onProgress: ProgressFn): Runner<T> {
  const worker = new Worker(new URL(import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.mjs', import.meta.url), { workerData: { kind, payload } });
  let settled = false;
  let cancelled = false;
  const promise = new Promise<T>((resolve, reject) => {
    worker.on('message', (m: any) => {
      if (m.type === 'progress') onProgress(m.fraction, m.message);
      else if (m.type === 'done') {
        settled = true;
        resolve(m.result as T);
        worker.terminate();
      } else if (m.type === 'error') {
        settled = true;
        reject(m.user ? new UserError(m.message) : new Error(m.message));
        worker.terminate();
      }
    });
    worker.on('error', (e) => {
      if (!settled) {
        settled = true;
        reject(e);
      }
    });
    worker.on('exit', () => {
      if (!settled) {
        settled = true;
        reject(new UserError(cancelled ? '已取消。' : '计算意外中断（可能是内存不足）。'));
      }
    });
  });
  return {
    promise,
    cancel: () => {
      cancelled = true;
      worker.terminate();
    },
  };
}

/** 后台任务管理：每个项目同一时间只跑一个任务。 */
export class JobManager {
  private jobs = new Map<string, JobInfo>();
  private cancels = new Map<string, () => void>();

  get(id: string): JobInfo | undefined {
    return this.jobs.get(id);
  }

  forProject(projectId: string): JobInfo[] {
    return [...this.jobs.values()].filter((j) => j.projectId === projectId).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  running(projectId: string): JobInfo | undefined {
    return [...this.jobs.values()].find((j) => j.projectId === projectId && j.status === 'running');
  }

  /**
   * start 会先同步检查，然后在后台执行。
   * make(progress) 返回 Runner；finish(result) 在成功后把结果写回项目。
   */
  start<T>(
    projectId: string,
    kind: JobInfo['kind'],
    title: string,
    make: (progress: ProgressFn) => Runner<T>,
    finish: (result: T) => void | string,
  ): JobInfo {
    const busy = this.running(projectId);
    if (busy) throw new UserError(`“${busy.title}”还在运行。请等它完成，或先取消。`);
    const job: JobInfo = {
      id: newId('j'),
      projectId,
      kind,
      title,
      status: 'running',
      progress: 0,
      message: '开始',
      startedAt: new Date().toISOString(),
    };
    this.jobs.set(job.id, job);
    const progress: ProgressFn = (f, m) => {
      if (job.status !== 'running') return;
      job.progress = Math.max(job.progress, Math.min(1, Number.isFinite(f) ? f : 0));
      if (m) job.message = m;
    };
    let runner: Runner<T>;
    try {
      runner = make(progress);
    } catch (e) {
      this.jobs.delete(job.id);
      throw e;
    }
    this.cancels.set(job.id, runner.cancel);
    runner.promise.then(
      (res) => {
        if (job.status !== 'running') return;
        try {
          const note = finish(res);
          if (typeof note === 'string' && note) job.note = note;
          job.status = 'done';
          job.progress = 1;
          job.message = '完成';
        } catch (e: any) {
          job.status = 'failed';
          job.error = e instanceof UserError ? e.message : `保存结果时出错：${e?.message ?? e}`;
        }
        job.finishedAt = new Date().toISOString();
        this.cancels.delete(job.id);
      },
      (e: any) => {
        if (job.status !== 'running') return;
        job.status = 'failed';
        job.error = e instanceof UserError ? e.message : `出现了意外错误：${e?.message ?? e}`;
        job.finishedAt = new Date().toISOString();
        this.cancels.delete(job.id);
      },
    );
    this.prune();
    return job;
  }

  cancel(id: string): JobInfo {
    const job = this.jobs.get(id);
    if (!job) throw new UserError('找不到这个任务。');
    if (job.status === 'running') {
      job.status = 'cancelled';
      job.message = '已取消';
      job.finishedAt = new Date().toISOString();
      this.cancels.get(id)?.();
      this.cancels.delete(id);
    }
    return job;
  }

  /** 等待任务结束（给 MCP 用） */
  async wait(id: string, timeoutMs: number): Promise<JobInfo> {
    const start = Date.now();
    for (;;) {
      const j = this.jobs.get(id);
      if (!j) throw new UserError('找不到这个任务。');
      if (j.status !== 'running') return j;
      if (Date.now() - start > timeoutMs) return j;
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  cancelAll(): void {
    for (const id of [...this.cancels.keys()]) this.cancel(id);
  }

  private prune() {
    const done = [...this.jobs.values()].filter((j) => j.status !== 'running');
    if (done.length > 100) {
      done.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      for (const j of done.slice(0, done.length - 100)) this.jobs.delete(j.id);
    }
  }
}
