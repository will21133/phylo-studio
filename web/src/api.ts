import type { TreeStyle, StyleCommand } from '../../core/style.ts';

export type { TreeStyle, StyleCommand };

export class ApiError extends Error {}

async function req<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  let r: Response;
  try {
    r = await fetch(path, {
      method,
      headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
  } catch {
    throw new ApiError('连不上 Phylo Studio 服务。请确认软件还在运行。');
  }
  const ct = r.headers.get('content-type') ?? '';
  const data = ct.includes('json') ? await r.json() : await r.text();
  if (!r.ok) throw new ApiError((data as any)?.error ?? '请求失败，请重试。');
  return data as T;
}

export interface EngineInfo {
  name: 'mafft' | 'iqtree';
  path: string | null;
  version: string | null;
}

export interface Info {
  version: string;
  dataDir: string;
  engines: EngineInfo[];
  mcp: { command: string; args: string[] };
}

export interface ProjectSummaryItem {
  id: string;
  name: string;
  updatedAt: string;
  nSeq: number;
  nTrees: number;
  type?: 'dna' | 'protein';
}

export interface Job {
  id: string;
  projectId: string;
  kind: 'align' | 'build';
  title: string;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  progress: number;
  message: string;
  error?: string;
}

export interface TreeInfo {
  id: string;
  name: string;
  createdAt: string;
  source: 'built' | 'imported';
  params?: any;
  nTaxa: number;
  nSites?: number;
  bestModel?: string;
  logLikelihood?: number;
  engineVersion?: string;
  durationMs?: number;
  warnings: string[];
  stale: boolean;
  hasSupport: boolean;
}

export interface Summary {
  id: string;
  name: string;
  rev: number;
  updatedAt: string;
  dataset: null | {
    sourceName: string;
    format: string;
    type: 'dna' | 'protein';
    count: number;
    minLength: number;
    maxLength: number;
    names: string[];
  };
  alignment: null | {
    method: 'mafft' | 'builtin' | 'input';
    engineVersion?: string;
    stale: boolean;
    length?: number;
    gapColumns?: number;
    variableSites?: number;
  };
  trees: TreeInfo[];
  activeTreeId: string | null;
  style: TreeStyle;
  canUndo: boolean;
  canRedo: boolean;
  history: { at: string; source: 'user' | 'ai'; text: string }[];
  runningJob: Job | null;
}

export interface RenderNode {
  id: number;
  isLeaf: boolean;
  isRoot: boolean;
  name?: string;
  label: string;
  start: number;
  end: number;
  support?: number;
  collapsed: boolean;
  color?: string;
  length?: number;
  key?: string;
}

export interface Rendered {
  svg: string;
  width: number;
  height: number;
  warnings: string[];
  rootNote: string;
  leafOrder: string[];
  nodes: RenderNode[];
}

export const api = {
  info: () => req<Info>('GET', '/api/info'),
  list: () => req<ProjectSummaryItem[]>('GET', '/api/projects'),
  create: (name: string) => req<Summary>('POST', '/api/projects', { name }),
  get: (id: string) => req<Summary>('GET', `/api/projects/${id}`),
  rev: (id: string) => req<{ rev: number; job: Job | null }>('GET', `/api/projects/${id}/rev`),
  rename: (id: string, name: string) => req('PATCH', `/api/projects/${id}`, { name }),
  remove: (id: string) => req('DELETE', `/api/projects/${id}`),
  sequences: (id: string) =>
    req<{ dataset: { name: string; seq: string }[]; alignment: { name: string; seq: string }[] | null; type: 'dna' | 'protein' | null }>('GET', `/api/projects/${id}/sequences`),
  importSeqs: (id: string, text: string, fileName: string) =>
    req<{ warnings: string[]; aligned: boolean; type: string; count: number }>('POST', `/api/projects/${id}/import`, { text, fileName }),
  importTree: (id: string, text: string, fileName: string) => req('POST', `/api/projects/${id}/import-tree`, { text, fileName }),
  example: (id: string) => req<{ warnings: string[]; aligned: boolean; count: number }>('POST', `/api/projects/${id}/example`),
  removeSeqs: (id: string, names: string[]) => req('POST', `/api/projects/${id}/remove-sequences`, { names }),
  align: (id: string, method: 'mafft' | 'builtin') => req<Job>('POST', `/api/projects/${id}/align`, { method }),
  build: (id: string, params: unknown) => req<Job>('POST', `/api/projects/${id}/build`, { params }),
  job: (jobId: string) => req<Job>('GET', `/api/jobs/${jobId}`),
  cancel: (jobId: string) => req<Job>('POST', `/api/jobs/${jobId}/cancel`),
  setActiveTree: (id: string, treeId: string) => req('POST', `/api/projects/${id}/active-tree`, { treeId }),
  renameTree: (id: string, treeId: string, name: string) => req('PATCH', `/api/projects/${id}/trees/${treeId}`, { name }),
  deleteTree: (id: string, treeId: string) => req('DELETE', `/api/projects/${id}/trees/${treeId}`),
  style: (id: string, commands: StyleCommand[]) => req('POST', `/api/projects/${id}/style`, { commands }),
  undo: (id: string) => req('POST', `/api/projects/${id}/undo`),
  redo: (id: string) => req('POST', `/api/projects/${id}/redo`),
  render: (id: string, selected: number | null, interactive = true) =>
    req<Rendered>('GET', `/api/projects/${id}/render?interactive=${interactive ? 1 : 0}${selected !== null ? `&selected=${selected}` : ''}`),
  newick: (id: string, display: boolean) => req<string>('GET', `/api/projects/${id}/export/newick?display=${display ? 1 : 0}`),
  alignmentFasta: (id: string) => req<string>('GET', `/api/projects/${id}/export/alignment`),
  methods: (id: string, lang: 'zh' | 'en') => req<{ text: string; refs: string[] }>('GET', `/api/projects/${id}/methods?lang=${lang}`),
};

export function download(name: string, content: string | Blob, type = 'text/plain;charset=utf-8') {
  const blob = typeof content === 'string' ? new Blob([content], { type }) : content;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function safeFileName(s: string): string {
  return s.replace(/[\\/:*?"<>|\n\r\t]+/g, '_').trim().slice(0, 80) || '未命名';
}

export async function svgToPng(svg: string, width: number, height: number, scale: number): Promise<Blob> {
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('图片生成失败'));
      img.src = url;
    });
    const maxSide = 16000;
    const s = Math.min(scale, maxSide / width, maxSide / height);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * s));
    canvas.height = Math.max(1, Math.round(height * s));
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('图片生成失败'))), 'image/png'));
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function readFileText(file: File, maxBytes = 80 * 1024 * 1024): Promise<string> {
  if (file.size > maxBytes) return Promise.reject(new ApiError('文件太大了（超过 80 MB）。'));
  return file.text();
}
