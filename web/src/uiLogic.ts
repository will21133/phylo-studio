/** 界面里与 DOM 无关的小逻辑（单独放在这里，便于测试）。 */

/**
 * 串行队列：按调用顺序一个接一个执行，前一个失败不影响后一个。
 * 用于撤销 / 重做：连续快速按键时每一次都会按顺序发给服务器，由服务器判断能否执行。
 */
export function createSerialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  let pending = 0;
  return {
    run<T>(fn: () => Promise<T>): Promise<T> {
      pending++;
      const p = tail.then(fn).finally(() => {
        pending--;
      });
      tail = p.catch(() => {});
      return p;
    },
    /** 还没执行完的任务数（包括正在执行的） */
    get pending() {
      return pending;
    },
  };
}

/**
 * 按进度速度估计剩余时间（毫秒）。运行不到 minElapsedMs、进度太少或已接近完成时返回 null。
 */
export function estimateRemainingMs(progress: number, elapsedMs: number, minElapsedMs = 10_000): number | null {
  if (!Number.isFinite(progress) || !Number.isFinite(elapsedMs)) return null;
  if (elapsedMs < minElapsedMs || progress < 0.01 || progress >= 0.999) return null;
  return (elapsedMs * (1 - progress)) / progress;
}

/** “约剩 4 分钟” */
export function formatRemaining(ms: number): string {
  const s = Math.max(0, ms / 1000);
  if (s < 60) return '约剩不到 1 分钟';
  const m = Math.round(s / 60);
  if (m < 60) return `约剩 ${m} 分钟`;
  const h = Math.floor(m / 60);
  return m % 60 ? `约剩 ${h} 小时 ${m % 60} 分钟` : `约剩 ${h} 小时`;
}

/** 服务器表示“没有可以撤销 / 重做的操作”的提示：快速连按超出时属于正常情况，不必弹出错误 */
export function isNothingToUndo(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /^没有可以(撤销|重做)的操作/.test(msg);
}
