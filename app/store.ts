import { mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, existsSync, rmdirSync, rmSync, statSync, fsyncSync, openSync, closeSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { UserError } from '../core/util.ts';
import { sanitizeStyle } from '../core/style.ts';
import type { Project, ProjectSummary } from '../core/model.ts';
import { SCHEMA_VERSION } from '../core/model.ts';

/**
 * 项目存储：每个项目一个 JSON 文件。
 * - 写入先写临时文件再改名，断电或崩溃不会留下写了一半的文件。
 * - 跨进程加锁（界面服务和 MCP 服务可能同时改同一个项目）。
 * - 删除只是移到回收站文件夹，可以找回。
 */

export function defaultDataDir(): string {
  if (process.env.PHYLO_DATA_DIR) return process.env.PHYLO_DATA_DIR;
  return join(homedir(), 'Documents', 'Phylo Studio');
}

const ID_RE = /^[a-z0-9]{6,40}$/;

export class Store {
  readonly root: string;
  readonly projectsDir: string;
  readonly trashDir: string;

  constructor(root = defaultDataDir()) {
    this.root = root;
    this.projectsDir = join(root, 'projects');
    this.trashDir = join(root, 'trash');
    this.ensureDirs();
  }

  /** 数据文件夹在运行中被删除或移动时自动重建 */
  private ensureDirs() {
    mkdirSync(this.projectsDir, { recursive: true });
    mkdirSync(this.trashDir, { recursive: true });
  }

  private file(id: string): string {
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new UserError('项目编号不合法。');
    return join(this.projectsDir, id + '.json');
  }

  exists(id: string): boolean {
    return existsSync(this.file(id));
  }

  list(): ProjectSummary[] {
    const out: ProjectSummary[] = [];
    this.ensureDirs();
    for (const f of readdirSync(this.projectsDir)) {
      if (!f.endsWith('.json')) continue;
      const id = f.slice(0, -5);
      if (!ID_RE.test(id)) continue;
      try {
        const p = this.read(id);
        out.push({
          id: p.id,
          name: p.name,
          updatedAt: p.updatedAt,
          nSeq: p.dataset?.sequences.length ?? 0,
          nTrees: p.trees.length,
          type: p.dataset?.type,
        });
      } catch {
        // 损坏的文件跳过，不影响其他项目
      }
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  read(id: string): Project {
    const f = this.file(id);
    if (!existsSync(f)) throw new UserError('找不到这个项目，可能已经被删除。');
    let raw = '';
    for (let attempt = 0; ; attempt++) {
      try {
        raw = readFileSync(f, 'utf8');
        break;
      } catch (e: any) {
        // Windows：文件正在被替换时可能短暂无法读取
        if (attempt < 20 && ['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
          continue;
        }
        if (e.code === 'ENOENT') throw new UserError('找不到这个项目，可能已经被删除。');
        throw e;
      }
    }
    let p: Project;
    try {
      p = JSON.parse(raw);
    } catch {
      throw new UserError('项目文件已损坏，无法打开。');
    }
    return normalize(p);
  }

  /** 读取文件修改版本号（很快，用于界面轮询） */
  rev(id: string): number {
    const f = this.file(id);
    if (!existsSync(f)) return -1;
    return statSync(f).mtimeMs;
  }

  create(p: Project): void {
    this.withLock(p.id, () => this.writeAtomic(p.id, p));
  }

  /** 加锁读取、修改、写回。fn 可以直接修改传入的项目对象。 */
  update<T>(id: string, fn: (p: Project) => T): { project: Project; result: T } {
    return this.withLock(id, () => {
      const p = this.read(id);
      const result = fn(p);
      p.rev += 1;
      p.updatedAt = new Date().toISOString();
      this.writeAtomic(id, p);
      return { project: p, result };
    });
  }

  moveToTrash(id: string): void {
    this.withLock(id, () => {
      const f = this.file(id);
      if (!existsSync(f)) throw new UserError('找不到这个项目。');
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      renameSync(f, join(this.trashDir, `${id}__${stamp}.json`));
    });
  }

  listTrash(): { file: string; id: string; name: string; deletedAt: string; nSeq: number; nTrees: number }[] {
    const out = [];
    this.ensureDirs();
    for (const f of readdirSync(this.trashDir)) {
      const m = /^([a-z0-9]{6,40})__(.+)\.json$/.exec(f);
      if (!m) continue;
      try {
        const p = JSON.parse(readFileSync(join(this.trashDir, f), 'utf8')) as Project;
        out.push({ file: f, id: m[1], name: String(p.name ?? '未命名'), deletedAt: statSync(join(this.trashDir, f)).mtime.toISOString(), nSeq: p.dataset?.sequences?.length ?? 0, nTrees: p.trees?.length ?? 0 });
      } catch {
        /* 跳过损坏的文件 */
      }
    }
    return out.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
  }

  restoreFromTrash(file: string): string {
    const m = typeof file === 'string' ? /^([a-z0-9]{6,40})__[A-Za-z0-9TZ\-]+\.json$/.exec(file) : null;
    if (!m) throw new UserError('回收站里没有这个项目。');
    const src = join(this.trashDir, file);
    if (!existsSync(src)) throw new UserError('回收站里没有这个项目。');
    let id = m[1];
    if (this.exists(id)) id = 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const p = JSON.parse(readFileSync(src, 'utf8')) as Project;
    p.id = id;
    this.withLock(id, () => this.writeAtomic(id, normalize(p)));
    rmSync(src, { force: true });
    return id;
  }

  private writeAtomic(id: string, p: Project): void {
    const f = this.file(id);
    const tmp = f + '.' + process.pid + '.tmp';
    // 用可写句柄写入并刷盘（Windows 不允许对只读句柄 fsync）
    const fd = openSync(tmp, 'w');
    try {
      writeFileSync(fd, JSON.stringify(p));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Windows 上目标文件可能被其他进程（如杀毒软件）短暂占用，稍等重试
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, f);
        return;
      } catch (e: any) {
        if (attempt >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) {
          rmSync(tmp, { force: true });
          throw e;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
  }

  private withLock<T>(id: string, fn: () => T): T {
    const lock = this.file(id) + '.lock';
    this.ensureDirs();
    const start = Date.now();
    for (;;) {
      try {
        mkdirSync(lock);
        break;
      } catch (e: any) {
        if (e.code !== 'EEXIST') throw e;
        try {
          if (Date.now() - statSync(lock).mtimeMs > 15_000) {
            rmdirSync(lock); // 过期锁（进程崩溃留下的）
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() - start > 10_000) throw new UserError('项目正被另一个操作占用，请稍后再试。');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    try {
      return fn();
    } finally {
      try {
        rmdirSync(lock);
      } catch {
        /* 已被清理 */
      }
    }
  }
}

function normalize(p: Project): Project {
  if (!p || typeof p !== 'object' || typeof p.id !== 'string') throw new UserError('项目文件已损坏，无法打开。');
  p.schema = p.schema ?? SCHEMA_VERSION;
  p.trees = Array.isArray(p.trees) ? p.trees : [];
  p.history = Array.isArray(p.history) ? p.history : [];
  p.undo = Array.isArray(p.undo) ? p.undo.map(sanitizeStyle) : [];
  p.redo = Array.isArray(p.redo) ? p.redo.map(sanitizeStyle) : [];
  p.style = sanitizeStyle(p.style);
  p.dataset = p.dataset ?? null;
  p.alignment = p.alignment ?? null;
  p.metadata = p.metadata ?? null;
  p.rev = typeof p.rev === 'number' ? p.rev : 0;
  if (p.activeTreeId && !p.trees.some((t) => t.id === p.activeTreeId)) p.activeTreeId = p.trees.at(-1)?.id ?? null;
  return p;
}

export const APP_ROOT = process.env.PHYLO_APP_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..');
