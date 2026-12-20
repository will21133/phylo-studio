import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync, existsSync, statSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { join, normalize, extname, sep, basename, dirname } from 'node:path';
import { UserError } from '../core/util.ts';
import { keyOfNode, renderTree } from '../core/render.ts';
import { APP_VERSION } from '../core/model.ts';
import { Store, APP_ROOT } from './store.ts';
import type { RenameRule } from '../core/rename.ts';
import { Service } from './service.ts';

/**
 * 本地服务：只监听 127.0.0.1，只接受来自本机页面的请求。
 * - 检查 Host 头，防止 DNS 重绑定攻击。
 * - 修改类请求必须是 application/json（浏览器跨站表单无法伪造）并检查 Origin。
 */

const PORT = Number(process.env.PHYLO_PORT || 5178);
const SELF = fileURLToPath(import.meta.url);
/** 打包后服务端是 server.mjs，MCP 服务在同一目录的 mcp.mjs；开发时用源码 */
const MCP_ENTRY = process.env.PHYLO_MCP_ENTRY || (SELF.endsWith('.mjs') ? join(dirname(SELF), 'mcp.mjs') : join(APP_ROOT, 'mcp', 'main.ts'));
const HOST = '127.0.0.1';
const MAX_BODY = 80 * 1024 * 1024;
const DIST = join(APP_ROOT, 'dist');


// ---------- 桌面版：保存导出文件、在访达中显示 ----------

const SAVE_EXT = new Set(['svg', 'png', 'nwk', 'tre', 'fasta', 'fa', 'csv', 'txt', 'phylo', 'json']);
const savedPaths = new Set<string>();

function exportDir(): string {
  return process.env.PHYLO_EXPORT_DIR || join(homedir(), 'Downloads');
}

function saveExport(name: string, content: unknown, base64: boolean) {
  if (typeof content !== 'string') throw new UserError('没有要保存的内容。');
  let base = basename(name).replace(/[\\/:*?"<>|\n\r\t]+/g, '_').trim().slice(0, 120);
  const ext = extname(base).slice(1).toLowerCase();
  if (!base || !SAVE_EXT.has(ext)) throw new UserError('不支持保存这种文件。');
  const dir = exportDir();
  mkdirSync(dir, { recursive: true });
  const stem = base.slice(0, base.length - ext.length - 1);
  let target = join(dir, base);
  for (let k = 2; existsSync(target); k++) target = join(dir, `${stem} (${k}).${ext}`);
  writeFileSync(target, base64 ? Buffer.from(content, 'base64') : content, { flag: 'wx' });
  savedPaths.add(target);
  return { path: target, name: basename(target) };
}

function openPath(p: string, select = false) {
  const plat = process.platform;
  const [cmd, args] =
    plat === 'darwin' ? ['open', select ? ['-R', p] : [p]] : plat === 'win32' ? ['explorer', select ? [`/select,${p}`] : [p]] : ['xdg-open', [select ? dirname(p) : p]];
  spawn(cmd, args as string[], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

function reveal(p: string) {
  if (!savedPaths.has(p)) throw new UserError('找不到这个文件。');
  openPath(p, true);
  return { ok: true };
}

export function makeServer(service: Service, port = PORT) {
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const devOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, 'http://127.0.0.1:5173', 'http://localhost:5173']);

  const send = (res: ServerResponse, code: number, body: unknown, type = 'application/json; charset=utf-8') => {
    const data = typeof body === 'string' || body instanceof Buffer ? body : JSON.stringify(body);
    res.writeHead(code, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
    });
    res.end(data);
  };

  const readBody = (req: IncomingMessage): Promise<any> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY) {
          reject(new UserError('文件太大了（超过 80 MB）。'));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new UserError('请求格式不正确。'));
        }
      });
      req.on('error', reject);
    });

  const serveStatic = (res: ServerResponse, urlPath: string) => {
    if (!existsSync(DIST)) {
      send(res, 200, '<h1>界面还没有构建</h1><p>请先运行 <code>npm run build</code>。</p>', 'text/html; charset=utf-8');
      return;
    }
    let p = decodeURIComponent(urlPath.split('?')[0]);
    if (p === '/' || !extname(p)) p = '/index.html';
    const file = normalize(join(DIST, p));
    if (!file.startsWith(DIST + sep) || !existsSync(file) || !statSync(file).isFile()) {
      send(res, 404, '找不到', 'text/plain; charset=utf-8');
      return;
    }
    const types: Record<string, string> = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.ico': 'image/x-icon',
      '.woff2': 'font/woff2',
    };
    res.writeHead(200, {
      'Content-Type': types[extname(file)] ?? 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'",
      'Cache-Control': p === '/index.html' ? 'no-store' : 'public, max-age=31536000, immutable',
    });
    res.end(readFileSync(file));
  };

  type Handler = (m: RegExpMatchArray, body: any, url: URL) => Promise<unknown> | unknown;
  const routes: [string, RegExp, Handler][] = [
    ['GET', /^\/api\/info$/, async () => ({
      version: APP_VERSION,
      dataDir: service.store.root,
      exportDir: exportDir(),
      desktop: process.env.PHYLO_DESKTOP === '1',
      engines: await service.engines(),
      mcp: { command: process.execPath, args: [MCP_ENTRY], env: { PHYLO_DATA_DIR: service.store.root } },
    })],
    ['POST', /^\/api\/save$/, (_m, b) => saveExport(String(b.name ?? ''), b.content, b.encoding === 'base64')],
    ['POST', /^\/api\/reveal$/, (_m, b) => reveal(String(b.path ?? ''))],
    ['POST', /^\/api\/open-data-folder$/, () => (openPath(service.store.root), { ok: true })],
    ['POST', /^\/api\/selftest$/, (_m, b) => {
      if (process.env.PHYLO_SELFTEST !== '1') throw new UserError('找不到这个接口。');
      const line = JSON.stringify({ at: new Date().toISOString(), ...b });
      console.log('[selftest] ' + line);
      appendFileSync(join(service.store.root, 'selftest.log'), line + '\n');
      return { ok: true };
    }],
    ['GET', /^\/api\/trash$/, () => service.store.listTrash()],
    ['POST', /^\/api\/trash\/restore$/, (_m, b) => ({ id: service.store.restoreFromTrash(String(b.file ?? '')) })],
    ['POST', /^\/api\/projects-import$/, (_m, b) => service.summary(service.importProject(String(b.text ?? '')).id)],
    ['POST', /^\/api\/projects\/([^/]+)\/duplicate$/, (m) => service.summary(service.duplicateProject(m[1]).id)],
    ['GET', /^\/api\/projects\/([^/]+)\/thumb$/, (m) => {
      const p = service.store.read(m[1]);
      const t = p.trees.find((x) => x.id === p.activeTreeId);
      if (!t) return '';
      const n = Math.max(2, t.nTaxa);
      const rh = Math.max(3, Math.min(16, 200 / n));
      const st = { ...p.style, layout: 'rectangular' as const, width: 220, rowHeight: rh, fontSize: Math.max(4, rh * 0.75), showSupport: false, showScale: false, showBranchLengths: false, cladeLabels: {} };
      return renderTree(t.newick, {}, { ...st, strips: [], legend: false }, { meta: p.metadata ?? null }).svg;
    }],
    ['GET', /^\/api\/projects\/([^/]+)\/export\/project$/, (m) => service.exportProject(m[1])],
    ['POST', /^\/api\/projects\/([^/]+)\/rename$/, (m, b) => service.renameTaxa(m[1], b.rule as RenameRule, !!b.preview)],
    ['POST', /^\/api\/ncbi\/search$/, (_m, b) => service.searchNcbi(String(b.term ?? ''), b.db === 'protein' ? 'protein' : 'nuccore', Number(b.retmax) || 100)],
    ['POST', /^\/api\/projects\/([^/]+)\/ncbi$/, (m, b) =>
      service.startFetchNcbi(m[1], String(b.accessions ?? ''), b.db === 'protein' ? 'protein' : 'nuccore', ['organism_accession', 'accession', 'title'].includes(b.style) ? b.style : 'organism_accession', b.mode === 'append' ? 'append' : 'replace')],
    ['POST', /^\/api\/projects\/([^/]+)\/metadata$/, (m, b) => {
      const r = service.importMetadata(m[1], String(b.text ?? ''), String(b.fileName ?? ''));
      return { columns: r.columns, rows: r.rows, matched: r.matched, total: r.total, unmatchedTaxa: r.unmatchedTaxa, unusedRows: r.unusedRows };
    }],
    ['GET', /^\/api\/projects\/([^/]+)\/metadata\/categories$/, (m, _b, url) => service.metadataCategories(m[1], url.searchParams.get('column') ?? '')],
    ['DELETE', /^\/api\/projects\/([^/]+)\/metadata$/, (m) => (service.removeMetadata(m[1]), { ok: true })],
    ['POST', /^\/api\/projects\/([^/]+)\/trim$/, (m, b) => (service.trimAlignment(m[1], Number(b.maxGap)), { ok: true })],
    ['POST', /^\/api\/projects\/([^/]+)\/trimal$/, (m, b) => service.startTrimal(m[1], ['automated1', 'gappyout', 'strict'].includes(b.mode) ? b.mode : 'automated1')],
    ['POST', /^\/api\/projects\/([^/]+)\/untrim$/, (m) => (service.restoreAlignment(m[1]), { ok: true })],
    ['GET', /^\/api\/projects\/([^/]+)\/distances$/, (m, _b, url) => {
      const d = service.distances(m[1], (url.searchParams.get('model') ?? 'p') as any, (url.searchParams.get('gaps') ?? 'pairwise') as any);
      if (d.names.length > 400) return { ...d, matrix: null, tooLarge: true };
      return d;
    }],
    ['GET', /^\/api\/projects\/([^/]+)\/distances\.csv$/, (m, _b, url) => service.distancesCsv(m[1], (url.searchParams.get('model') ?? 'p') as any, (url.searchParams.get('gaps') ?? 'pairwise') as any)],
    ['GET', /^\/api\/projects\/([^/]+)\/compare$/, (m, _b, url) => service.compare(m[1], url.searchParams.get('a') ?? '', url.searchParams.get('b') ?? '')],
    ['GET', /^\/api\/projects$/, () => service.store.list()],
    ['POST', /^\/api\/projects$/, (_m, b) => service.summary(service.createProject(b.name).id)],
    ['GET', /^\/api\/projects\/([^/]+)$/, (m) => service.summary(m[1])],
    ['GET', /^\/api\/projects\/([^/]+)\/rev$/, (m) => ({ rev: service.store.rev(m[1]), job: service.jobs.running(m[1]) ?? null })],
    ['PATCH', /^\/api\/projects\/([^/]+)$/, (m, b) => (service.renameProject(m[1], b.name), service.summary(m[1]))],
    ['DELETE', /^\/api\/projects\/([^/]+)$/, (m) => (service.deleteProject(m[1]), { ok: true })],
    ['GET', /^\/api\/projects\/([^/]+)\/sequences$/, (m) => {
      const p = service.store.read(m[1]);
      return { dataset: p.dataset?.sequences ?? [], alignment: p.alignment?.sequences ?? null, type: p.dataset?.type ?? null };
    }],
    ['POST', /^\/api\/projects\/([^/]+)\/import$/, (m, b) => {
      const r = service.importSequences(m[1], String(b.text ?? ''), String(b.fileName ?? ''), 'user', b.mode === 'append' ? 'append' : 'replace', false, b.type || undefined);
      return { warnings: r.warnings, aligned: r.aligned, type: r.type, count: r.count, added: (r as any).added };
    }],
    ['POST', /^\/api\/projects\/([^/]+)\/import-tree$/, (m, b) => {
      const r = service.importTreeReport(m[1], String(b.text ?? ''), String(b.fileName ?? ''));
      return { treeId: r.tree.id, taxa: r.tree.nTaxa, warnings: r.warnings };
    }],
    ['POST', /^\/api\/projects\/([^/]+)\/trees\/([^/]+)\/support$/, (m, b) => (service.setTreeSupport(m[1], m[2], String(b.setId ?? '')), { ok: true })],
    ['POST', /^\/api\/projects\/([^/]+)\/example$/, (m) => {
      const r = service.loadExample(m[1]);
      return { warnings: r.warnings, aligned: r.aligned, type: r.type, count: r.count };
    }],
    ['POST', /^\/api\/projects\/([^/]+)\/data-type$/, (m, b) => {
      const r = service.setDataType(m[1], b.type);
      return { type: r.type, changed: r.changed, realign: r.realign };
    }],
    ['POST', /^\/api\/projects\/([^/]+)\/remove-sequences$/, (m, b) => (service.removeSequences(m[1], b.names), { ok: true })],
    ['POST', /^\/api\/projects\/([^/]+)\/align$/, (m, b) => service.startAlign(m[1], b.method, 'user', ['auto', 'linsi', 'fftns2'].includes(b.strategy) ? b.strategy : 'auto')],
    ['POST', /^\/api\/projects\/([^/]+)\/build$/, (m, b) => service.startBuild(m[1], b.params)],
    ['GET', /^\/api\/projects\/([^/]+)\/jobs$/, (m) => service.jobs.forProject(m[1])],
    ['POST', /^\/api\/jobs\/([^/]+)\/cancel$/, (m) => service.jobs.cancel(m[1])],
    ['GET', /^\/api\/jobs\/([^/]+)$/, (m) => {
      const j = service.jobs.get(m[1]);
      if (!j) throw new UserError('找不到这个任务。');
      return j;
    }],
    ['POST', /^\/api\/projects\/([^/]+)\/active-tree$/, (m, b) => (service.setActiveTree(m[1], b.treeId), { ok: true })],
    ['PATCH', /^\/api\/projects\/([^/]+)\/trees\/([^/]+)$/, (m, b) => (service.renameTree(m[1], m[2], b.name), { ok: true })],
    ['DELETE', /^\/api\/projects\/([^/]+)\/trees\/([^/]+)$/, (m) => (service.deleteTree(m[1], m[2]), { ok: true })],
    ['POST', /^\/api\/projects\/([^/]+)\/style$/, (m, b) => (service.style(m[1], b.commands), { ok: true })],
    ['POST', /^\/api\/projects\/([^/]+)\/undo$/, (m) => (service.undo(m[1]), { ok: true })],
    ['POST', /^\/api\/projects\/([^/]+)\/redo$/, (m) => (service.redo(m[1]), { ok: true })],
    ['GET', /^\/api\/projects\/([^/]+)\/render$/, (m, _b, url) => {
      const sel = url.searchParams.get('selected');
      const { result, tree } = service.render(m[1], {
        interactive: url.searchParams.get('interactive') === '1',
        selectedId: sel !== null && sel !== '' ? Number(sel) : null,
        treeId: url.searchParams.get('tree') ?? undefined,
      });
      return {
        svg: result.svg,
        width: result.width,
        height: result.height,
        warnings: [...result.warnings, ...tree.warnings],
        rootNote: result.rootNote,
        leafOrder: result.leafOrder,
        nodes: result.nodes.map((n) => ({ ...n, key: n.isLeaf && !n.collapsed ? undefined : keyOfNode(result, n) })),
      };
    }],
    ['GET', /^\/api\/projects\/([^/]+)\/export\/newick$/, (m, _b, url) => service.exportNewick(m[1], { treeId: url.searchParams.get('tree') ?? undefined, displayNames: url.searchParams.get('display') === '1' })],
    ['GET', /^\/api\/projects\/([^/]+)\/export\/alignment$/, (m) => service.exportAlignment(m[1])],
    ['GET', /^\/api\/projects\/([^/]+)\/methods$/, (m, _b, url) => service.methods(m[1], url.searchParams.get('lang') === 'en' ? 'en' : 'zh', url.searchParams.get('tree') ?? undefined)],
  ];

  return createServer(async (req, res) => {
    try {
      const host = req.headers.host ?? '';
      if (!allowedHosts.has(host)) {
        send(res, 403, { error: '拒绝访问。' });
        return;
      }
      const url = new URL(req.url ?? '/', `http://${host}`);
      const method = req.method ?? 'GET';
      if (!url.pathname.startsWith('/api/')) {
        if (method !== 'GET' && method !== 'HEAD') return send(res, 405, { error: '不支持' });
        return serveStatic(res, url.pathname);
      }
      if (method !== 'GET') {
        const origin = req.headers.origin;
        if (origin && !devOrigins.has(origin)) return send(res, 403, { error: '拒绝访问。' });
        if (!(req.headers['content-type'] ?? '').startsWith('application/json')) {
          return send(res, 415, { error: '请求格式不正确。' });
        }
      }
      for (const [m, re, h] of routes) {
        if (m !== method) continue;
        const match = url.pathname.match(re);
        if (!match) continue;
        const body = method === 'GET' ? {} : await readBody(req);
        const out = await h(match, body ?? {}, url);
        if (typeof out === 'string') return send(res, 200, out, 'text/plain; charset=utf-8');
        return send(res, 200, out ?? { ok: true });
      }
      send(res, 404, { error: '找不到这个接口。' });
    } catch (e: any) {
      if (e instanceof UserError) {
        send(res, 400, { error: e.message });
      } else {
        console.error(e);
        send(res, 500, { error: '出现了意外错误，请重试。如果反复出现，请把操作步骤反馈给我们。' });
      }
    }
  });
}

