import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { readFileSync, statSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, extname, basename, dirname, isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { svgToPngBuffer } from '../app/png.ts';
import type { RenameRule } from '../core/rename.ts';
import { UserError } from '../core/util.ts';
import { cladeKey } from '../core/tree.ts';
import { keyOfNode, type RenderResult } from '../core/render.ts';
import type { StyleCommand } from '../core/style.ts';
import { APP_VERSION } from '../core/model.ts';
import { Service } from '../app/service.ts';
import { locateMafft, locateIqtree, locateTrimal } from '../app/engines.ts';

/**
 * Phylo Studio 的 MCP 服务。
 * AI 客户端（如 Claude）可以用它完成：导入数据、比对、建树、改图、导出。
 * 与图形界面共用同一个项目文件夹，AI 做的修改会实时出现在界面上，并且都能撤销。
 */

const MAX_IMPORT_BYTES = 80 * 1024 * 1024;

const IQ_BASE = new Set(
  (
    'MFP MF TEST TESTONLY MFP+MERGE JC JC69 F81 K80 K2P HKY HKY85 TN TN93 TNe K81 K3P K81u K3Pu TPM2 TPM2u TPM3 TPM3u TIM TIMe TIM2 TIM2e TIM3 TIM3e TVM TVMe SYM GTR ' +
    'LG WAG JTT JTTDCMut Dayhoff DCMut mtREV mtART mtZOA mtMAM mtInv mtMet mtVer rtREV cpREV VT PMB Blosum62 HIVb HIVw FLU FLAVI Poisson GTR20 LG4M LG4X EX2 EX3 EHO EX_EHO ' +
    'C10 C20 C30 C40 C50 C60 GY MG KOSI07 SCHN05 ECMK07 ECMrest JC2 GTR2 BIN'
  ).split(' ').map((x) => x.toUpperCase()),
);
/** 检查 IQ-TREE 模型名的主体部分，避免把“FOO+G”原样交给 IQ-TREE 得到难懂的报错 */
function checkIqModel(model: string) {
  const m = model.trim();
  if (!m || m.length > 200 || /[\s;'"`$&|<>]/.test(m)) throw new UserError('模型名不正确，例如 GTR+F+G4、HKY+I、LG+G4，或 MFP（自动选择）。');
  const base = m.split('+')[0].toUpperCase();
  if (IQ_BASE.has(base) || /^(Q|NQ)\./i.test(base) || /^C\d+$/.test(base)) return;
  throw new UserError(`IQ-TREE 不认识模型“${m.split('+')[0]}”。DNA 常用：GTR、HKY、TN、K80、JC；蛋白质：LG、WAG、JTT；不确定时用 MFP 自动选择。`);
}

export function createMcpServer(service: Service): McpServer {
  const server = new McpServer({ name: 'phylo-studio', version: APP_VERSION });
  const AI = 'ai' as const;

  const ok = (data: unknown) => ({ content: [{ type: 'text' as const, text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] });
  const fail = (e: unknown) => ({
    isError: true,
    content: [{ type: 'text' as const, text: e instanceof UserError ? e.message : `意外错误：${(e as Error)?.message ?? e}` }],
  });
  const wrap =
    <A,>(fn: (a: A) => Promise<unknown> | unknown) =>
    async (a: A) => {
      try {
        return ok(await fn(a));
      } catch (e) {
        return fail(e);
      }
    };

  const pid = z.string().describe('项目编号（用 list_projects 或 create_project 获得）');
  const taxaArg = z.array(z.string()).min(1).describe('物种（序列）名称列表，必须和树上的名字完全一致');

  /** 输出路径：相对路径放在导出文件夹（PHYLO_EXPORT_DIR，默认“下载”）里；自动创建上级文件夹 */
  const exportRoot = () => process.env.PHYLO_EXPORT_DIR || join(homedir(), 'Downloads');
  const outPath = (path: string, exts: string[], overwrite?: boolean) => {
    const p = isAbsolute(path) ? resolve(path) : resolve(exportRoot(), path);
    if (!exts.includes(extname(p).toLowerCase())) throw new UserError(`文件名必须以 ${exts.join(' 或 ')} 结尾。`);
    if (existsSync(p) && !overwrite) throw new UserError(`文件已存在：${p}。如需覆盖，请设置 overwrite=true。`);
    try {
      mkdirSync(dirname(p), { recursive: true });
    } catch {
      throw new UserError(`无法创建文件夹：${dirname(p)}`);
    }
    return p;
  };
  const writeOut = (p: string, data: string | Buffer) => {
    try {
      writeFileSync(p, data);
    } catch (e: any) {
      throw new UserError(`无法写入 ${p}（${e?.code ?? e?.message ?? e}）。`);
    }
  };

  /** 名字可以是原名，也可以是改过的显示名称 */
  const resolveTaxa = (project_id: string, r: RenderResult, taxa: string[]) => {
    const labels = service.store.read(project_id).style.labels;
    const have = new Set(r.leafOrder);
    const byLabel = new Map<string, string>();
    for (const n of r.leafOrder) if (labels[n]) byLabel.set(labels[n], n);
    return taxa.map((t) => (have.has(t) ? t : (byLabel.get(t) ?? t)));
  };

  const brief = (id: string) => {
    const s = service.summary(id);
    return {
      ...s,
      dataset: s.dataset && { ...s.dataset, names: s.dataset.names.length > 300 ? [...s.dataset.names.slice(0, 300), `……共 ${s.dataset.names.length} 个`] : s.dataset.names },
      history: s.history.slice(0, 15),
    };
  };

  /** 找到包含这些物种的最小分支（最近共同祖先） */
  const mrca = (r: RenderResult, taxa: string[]) => {
    const pos = new Map(r.leafOrder.map((n, i) => [n, i]));
    const missing = taxa.filter((t) => !pos.has(t));
    if (missing.length) {
      const hint = r.leafOrder.slice(0, 20).join('、');
      throw new UserError(`树上没有这些名字：${missing.join('、')}。树上的名字例如：${hint}${r.leafOrder.length > 20 ? '……' : ''}`);
    }
    const idx = taxa.map((t) => pos.get(t)!);
    const lo = Math.min(...idx);
    const hi = Math.max(...idx);
    let best = r.nodes.find((n) => n.isRoot)!;
    for (const n of r.nodes) {
      if (n.start <= lo && n.end >= hi && n.end - n.start < best.end - best.start) best = n;
    }
    return best;
  };

  const waitAndReport = async (jobId: string, waitSeconds: number) => {
    const j = await service.jobs.wait(jobId, Math.max(1, Math.min(1800, waitSeconds)) * 1000);
    if (j.status === 'running') {
      return { job_id: j.id, status: 'running', progress: Math.round(j.progress * 100) + '%', message: j.message, hint: '还没完成。稍后用 get_job 查询，或用 cancel_job 取消。' };
    }
    if (j.status === 'failed') throw new UserError(j.error ?? '任务失败。');
    if (j.status === 'cancelled') throw new UserError('任务已取消。');
    const s = service.summary(j.projectId);
    const t = s.trees.find((x) => x.id === s.activeTreeId);
    return {
      job_id: j.id,
      status: 'done',
      note: j.note || undefined,
      sequences: s.dataset?.count,
      alignment: s.alignment ? { length: s.alignment.length, trimmed: !!s.alignment.trim } : null,
      ...(j.kind === 'build' && t ? { tree: { tree_id: t.id, name: t.name, taxa: t.nTaxa, best_model: t.bestModel, log_likelihood: t.logLikelihood } } : {}),
      hint: '用 get_project 查看完整情况。',
    };
  };

  server.registerTool(
    'list_projects',
    { title: '列出项目', description: '列出所有 Phylo Studio 项目（最近修改的在前）。', inputSchema: {}, annotations: { readOnlyHint: true } },
    wrap(() => service.store.list()),
  );

  server.registerTool(
    'create_project',
    { title: '新建项目', description: '新建一个空项目，返回项目编号。', inputSchema: { name: z.string().describe('项目名称') } },
    wrap(({ name }: { name: string }) => brief(service.createProject(name, AI).id)),
  );

  server.registerTool(
    'get_project',
    {
      title: '查看项目',
      description: '查看项目概况：序列、比对状态、已有的树、当前样式、最近的操作记录、正在运行的任务。',
      inputSchema: { project_id: pid },
      annotations: { readOnlyHint: true },
    },
    wrap(({ project_id }: { project_id: string }) => brief(project_id)),
  );

  server.registerTool(
    'import_sequences',
    {
      title: '导入序列',
      description:
        '导入序列文件（FASTA、PHYLIP、NEXUS、MEGA .meg）。可以给本机文件路径 file_path，或直接给文件内容 content。会替换项目里原有的序列。如果所有序列长度相同，会当作已比对的数据。数据类型默认自动判断，可用 data_type 指定。',
      inputSchema: {
        project_id: pid,
        file_path: z.string().optional().describe('本机上序列文件的路径'),
        content: z.string().optional().describe('文件内容（与 file_path 二选一）'),
        file_name: z.string().optional().describe('给数据起的名字（只用于显示）'),
        mode: z.enum(['replace', 'append']).optional().describe('replace：替换原有序列（默认）；append：追加到原有序列后面（之后需要重新比对）'),
        data_type: z.enum(['dna', 'protein']).optional().describe('数据类型：dna 或 protein。不填则自动判断'),
      },
    },
    wrap(({ project_id, file_path, content, file_name, mode, data_type }: { project_id: string; file_path?: string; content?: string; file_name?: string; mode?: 'replace' | 'append'; data_type?: 'dna' | 'protein' }) => {
      let text = content;
      let name = file_name;
      if (file_path) {
        const p = resolve(file_path);
        if (!existsSync(p) || !statSync(p).isFile()) throw new UserError(`找不到文件：${file_path}`);
        if (statSync(p).size > MAX_IMPORT_BYTES) throw new UserError('文件太大了（超过 80 MB）。');
        text = readFileSync(p, 'utf8');
        name = name ?? basename(p);
      }
      if (!text) throw new UserError('请提供 file_path 或 content。');
      const r = service.importSequences(project_id, text, name ?? '导入的序列', AI, mode ?? 'replace', false, data_type);
      return { total_sequences: r.count, type: r.type, already_aligned: r.aligned, warnings: r.warnings, next: r.count < 3 ? '建树至少需要 3 条序列，请继续导入（mode=append）。' : r.aligned ? '可以直接 build_tree。' : '下一步：align。' };
    }),
  );

  server.registerTool(
    'set_data_type',
    {
      title: '修改数据类型',
      description:
        '把项目序列的数据类型改为 DNA 或蛋白质（自动判断有误时使用）。由 MAFFT 或内置方法得到的比对会被清除，需要重新比对；按原类型建的树会标记为过期。',
      inputSchema: { project_id: pid, data_type: z.enum(['dna', 'protein']).describe('dna 或 protein') },
    },
    wrap(({ project_id, data_type }: { project_id: string; data_type: 'dna' | 'protein' }) => {
      const r = service.setDataType(project_id, data_type, AI);
      return { type: r.type, changed: r.changed, next: !r.changed ? '数据类型没有变化。' : r.realign ? '下一步：align。' : '比对保留；可以 build_tree。' };
    }),
  );

  server.registerTool(
    'load_example',
    { title: '载入示例数据', description: '载入内置的示例数据（10 条模拟 DNA 序列，未比对），用于试用。', inputSchema: { project_id: pid } },
    wrap(({ project_id }: { project_id: string }) => {
      const r = service.loadExample(project_id, AI);
      return { imported: r.count, type: r.type, note: '这是模拟数据，不是真实物种。' };
    }),
  );

  server.registerTool(
    'align',
    {
      title: '多序列比对',
      description: '对项目里的序列做多序列比对。默认用 MAFFT（推荐）；没有 MAFFT 时用内置方法。默认等待完成后返回。',
      inputSchema: {
        project_id: pid,
        method: z.enum(['mafft', 'builtin']).optional().describe('mafft（推荐）或 builtin'),
        strategy: z.enum(['auto', 'linsi', 'fftns2']).optional().describe('MAFFT 策略：auto（默认）、linsi（高精度，适合几百条以内）、fftns2（快速，适合大数据）'),
        wait_seconds: z.number().optional().describe('最多等待多少秒，默认 600'),
      },
    },
    wrap(async ({ project_id, method, strategy, wait_seconds }: { project_id: string; method?: 'mafft' | 'builtin'; strategy?: 'auto' | 'linsi' | 'fftns2'; wait_seconds?: number }) => {
      const m = method ?? (locateMafft() ? 'mafft' : 'builtin');
      const j = service.startAlign(project_id, m, AI, strategy ?? 'auto');
      return waitAndReport(j.id, wait_seconds ?? 600);
    }),
  );

  server.registerTool(
    'trim_alignment',
    {
      title: '修剪比对',
      description:
        '修剪比对中不可靠的列。method=trimal（推荐，trimal_mode：automated1 / gappyout / strict）或 method=gap（删除缺口比例超过 max_gap_percent 的列）。restore=true 恢复修剪前的比对。修剪总是基于原始比对；修剪后需要重新建树。',
      inputSchema: {
        project_id: pid,
        method: z.enum(['trimal', 'gap']).optional(),
        trimal_mode: z.enum(['automated1', 'gappyout', 'strict']).optional(),
        max_gap_percent: z.number().min(0).max(99).optional(),
        restore: z.boolean().optional(),
      },
    },
    wrap(async ({ project_id, method, trimal_mode, max_gap_percent, restore }: { project_id: string; method?: 'trimal' | 'gap'; trimal_mode?: 'automated1' | 'gappyout' | 'strict'; max_gap_percent?: number; restore?: boolean }) => {
      if (restore) service.restoreAlignment(project_id, AI);
      else if ((method ?? (locateTrimal() ? 'trimal' : 'gap')) === 'trimal') {
        const j = service.startTrimal(project_id, trimal_mode ?? 'automated1', AI);
        await waitAndReport(j.id, 300);
      } else service.trimAlignment(project_id, max_gap_percent ?? 50, AI);
      return { done: true, alignment: service.summary(project_id).alignment };
    }),
  );

  server.registerTool(
    'get_distance_matrix',
    {
      title: '距离矩阵',
      description: '计算比对后序列两两之间的进化距离。model：p / jc69 / k2p（DNA），p / poisson（蛋白质）。返回 CSV 文本；序列很多时可以给 output_path 保存为 .csv 文件。',
      inputSchema: {
        project_id: pid,
        model: z.enum(['p', 'jc69', 'k2p', 'poisson']).optional(),
        gaps: z.enum(['pairwise', 'complete']).optional(),
        output_path: z.string().optional().describe('保存路径，以 .csv 结尾；相对路径保存在导出文件夹（默认“下载”）'),
        overwrite: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false },
    },
    wrap(({ project_id, model, gaps, output_path, overwrite }: { project_id: string; model?: any; gaps?: any; output_path?: string; overwrite?: boolean }) => {
      const p = service.store.read(project_id);
      const m = model ?? (p.dataset?.type === 'protein' ? 'poisson' : 'k2p');
      const csv = service.distancesCsv(project_id, m, gaps ?? 'pairwise');
      if (!output_path) {
        if (csv.length > 200_000) throw new UserError('矩阵太大，请提供 output_path 保存为文件。');
        return csv;
      }
      const out = outPath(output_path, ['.csv'], overwrite);
      writeOut(out, csv);
      return { saved: out };
    }),
  );

  server.registerTool(
    'compare_trees',
    {
      title: '比较两棵树',
      description: '比较项目里的两棵树（用 get_project 查看树的编号）：拓扑是否相同、Robinson–Foulds 距离、各自独有的分组。只是画法或旋转不同的树会被判为相同。',
      inputSchema: { project_id: pid, tree_a: z.string(), tree_b: z.string() },
      annotations: { readOnlyHint: true },
    },
    wrap(({ project_id, tree_a, tree_b }: { project_id: string; tree_a: string; tree_b: string }) => {
      const r = service.compare(project_id, tree_a, tree_b);
      return { ...r, cladesOnlyInA: r.cladesOnlyInA.slice(0, 30), cladesOnlyInB: r.cladesOnlyInB.slice(0, 30) };
    }),
  );

  server.registerTool(
    'build_tree',
    {
      title: '建树',
      description:
        '用比对好的序列建系统发育树。method=iqtree：最大似然法（推荐，model 默认 MFP 自动选模型，bootstrap 默认 ufboot 1000 次）。method=nj：邻接法（快，model 可选 p / jc69 / k2p / poisson）。建好后自动成为当前显示的树，已有的颜色、改名、定根会自动继承。',
      inputSchema: {
        project_id: pid,
        method: z.enum(['iqtree', 'nj']).optional(),
        model: z.string().optional().describe('iqtree：MFP（自动）或如 GTR+G；nj：p / jc69 / k2p / poisson'),
        bootstrap: z.enum(['ufboot', 'standard', 'none']).optional().describe('仅 iqtree'),
        replicates: z.number().int().optional().describe('自展次数'),
        gaps: z.enum(['pairwise', 'complete']).optional().describe('仅 nj：缺口处理方式'),
        seed: z.number().int().optional().describe('随机数种子，用于复现'),
        wait_seconds: z.number().optional().describe('最多等待多少秒，默认 900'),
      },
    },
    wrap(async (a: { project_id: string; method?: 'iqtree' | 'nj'; model?: string; bootstrap?: 'ufboot' | 'standard' | 'none'; replicates?: number; gaps?: 'pairwise' | 'complete'; seed?: number; wait_seconds?: number }) => {
      const method = a.method ?? (locateIqtree() ? 'iqtree' : 'nj');
      if (method === 'nj' && a.model && !['p', 'jc69', 'k2p', 'poisson'].includes(a.model))
        throw new UserError(`邻接法的 model 只能是 p、jc69、k2p（DNA）或 poisson（蛋白质），收到“${a.model}”。像 GTR+G 这样的模型请用 method=iqtree。`);
      if (method === 'iqtree' && a.model) checkIqModel(a.model);
      const seed = a.seed ?? Math.floor(Math.random() * 1_000_000);
      const p = service.store.read(a.project_id);
      const params =
        method === 'iqtree'
          ? { method, model: a.model ?? 'MFP', bootstrap: a.bootstrap ?? 'ufboot', replicates: a.replicates ?? (a.bootstrap === 'standard' ? 100 : a.bootstrap === 'none' ? 0 : 1000), seed }
          : {
              method,
              model: (a.model ?? (p.dataset?.type === 'protein' ? 'poisson' : 'k2p')) as any,
              gaps: a.gaps ?? 'pairwise',
              replicates: a.replicates ?? 500,
              seed,
            };
      const j = service.startBuild(a.project_id, params as any, AI);
      return waitAndReport(j.id, a.wait_seconds ?? 900);
    }),
  );

  server.registerTool(
    'get_job',
    { title: '查看任务', description: '查看后台任务的进度。', inputSchema: { job_id: z.string() }, annotations: { readOnlyHint: true } },
    wrap(({ job_id }: { job_id: string }) => {
      const j = service.jobs.get(job_id);
      if (!j) throw new UserError('找不到这个任务（任务只在启动它的那个 MCP 会话里可见）。');
      return j;
    }),
  );

  server.registerTool(
    'cancel_job',
    { title: '取消任务', description: '取消正在运行的比对或建树任务。', inputSchema: { job_id: z.string() } },
    wrap(({ job_id }: { job_id: string }) => service.jobs.cancel(job_id)),
  );

  server.registerTool(
    'get_tree',
    {
      title: '读取树',
      description: '读取当前（或指定）的树：Newick 文本（含支持度，按当前定根输出）、按显示顺序的物种列表、定根方式和需要注意的提示（例如树是否已过期）。',
      inputSchema: { project_id: pid, tree_id: z.string().optional(), display_names: z.boolean().optional().describe('是否使用改过的显示名称') },
      annotations: { readOnlyHint: true },
    },
    wrap(({ project_id, tree_id, display_names }: { project_id: string; tree_id?: string; display_names?: boolean }) => {
      const { result, tree, project } = service.render(project_id, { treeId: tree_id });
      return {
        tree_id: tree.id,
        name: tree.name,
        rooting: result.rootNote,
        best_model: tree.bestModel,
        warnings: [...result.warnings, ...tree.warnings, ...service.treeNotes(project, tree)],
        newick: service.exportNewick(project_id, { treeId: tree_id, displayNames: display_names }).trim(),
        ...(result.leafOrder.length <= 100
          ? { taxa_in_display_order: result.leafOrder }
          : { taxa_count: result.leafOrder.length, note: '物种很多，显示顺序请看 newick（已按当前定根和排序输出）。' }),
      };
    }),
  );

  const styleTool = (
    name: string,
    title: string,
    description: string,
    shape: Record<string, z.ZodTypeAny>,
    build: (a: any, r: RenderResult) => { cmds: StyleCommand[]; note?: unknown },
  ) =>
    server.registerTool(
      name,
      { title, description, inputSchema: { project_id: pid, ...shape } },
      wrap((a: any) => {
        const { result } = service.render(a.project_id);
        if (Array.isArray(a.taxa)) a.taxa = resolveTaxa(a.project_id, result, a.taxa);
        if (Array.isArray(a.outgroup)) a.outgroup = resolveTaxa(a.project_id, result, a.outgroup);
        if (typeof a.name === 'string') a.name = resolveTaxa(a.project_id, result, [a.name])[0];
        const { cmds, note } = build(a, result);
        service.style(a.project_id, cmds, AI);
        const after = service.render(a.project_id);
        return { done: true, note, warnings: [...after.result.warnings, ...service.treeNotes(after.project, after.tree)], hint: '用户可以在界面上看到并撤销这次修改。' };
      }),
    );

  styleTool(
    'color_clade',
    '给分支上色',
    '给包含这些物种的最小分支（最近共同祖先）上色，分支线和物种名都会变色。只给一个物种名就只给这个物种上色。颜色用 #RRGGBB。',
    { taxa: taxaArg, color: z.string().describe('#RRGGBB，例如 #D55E00') },
    (a, r) => {
      const node = mrca(r, a.taxa);
      const key = keyOfNode(r, node);
      const members = key.split('\n');
      return { cmds: [{ op: 'setColor', key, color: a.color }], note: members.length > a.taxa.length ? `这个分支一共包含 ${members.length} 个物种：${members.slice(0, 30).join('、')}` : undefined };
    },
  );

  styleTool(
    'clear_color',
    '清除颜色',
    '清除包含这些物种的分支的颜色；all=true 时清除所有颜色。',
    { taxa: z.array(z.string()).optional(), all: z.boolean().optional() },
    (a, r) => (a.all ? { cmds: [{ op: 'clearColors' }] } : { cmds: [{ op: 'setColor', key: keyOfNode(r, mrca(r, a.taxa ?? [])), color: null }] }),
  );

  styleTool(
    'rename_taxon',
    '修改显示名称',
    '修改物种在图上显示的名称（不改变原始数据，随时可以恢复）。new_label 为空字符串表示恢复原名。',
    { name: z.string(), new_label: z.string() },
    (a, r) => {
      if (!r.leafOrder.includes(a.name)) throw new UserError(`树上没有“${a.name}”。`);
      return { cmds: [{ op: 'setLabel', name: a.name, label: a.new_label || null }] };
    },
  );

  styleTool(
    'set_root',
    '定根',
    '设置树根。给 outgroup（外类群物种列表）就以它们为外类群定根；mode=midpoint 为中点定根；mode=asis 为保持文件原样。',
    { outgroup: z.array(z.string()).optional(), mode: z.enum(['outgroup', 'midpoint', 'asis']).optional() },
    (a, r) => {
      if (a.outgroup?.length) {
        const missing = a.outgroup.filter((t: string) => !r.leafOrder.includes(t));
        if (missing.length) throw new UserError(`树上没有这些名字：${missing.join('、')}`);
        return { cmds: [{ op: 'setRoot', root: { mode: 'outgroup', taxa: a.outgroup } }] };
      }
      const mode = a.mode === 'asis' ? 'asis' : 'midpoint';
      return { cmds: [{ op: 'setRoot', root: { mode } }] };
    },
  );

  styleTool(
    'collapse_clade',
    '折叠/展开分支',
    '把包含这些物种的最小分支折叠成一个三角形（collapsed=false 为展开）。',
    { taxa: taxaArg, collapsed: z.boolean().optional() },
    (a, r) => {
      const node = mrca(r, a.taxa);
      if (node.isRoot) throw new UserError('这些物种的共同祖先就是树根，不能折叠整棵树。');
      return { cmds: [{ op: 'setCollapsed', key: keyOfNode(r, node), value: a.collapsed !== false }] };
    },
  );

  styleTool(
    'label_clade',
    '给分支加标签',
    '在包含这些物种的最小分支右侧加一个括号和文字标签（例如类群名称）。text 为空字符串表示去掉标签。',
    { taxa: taxaArg, text: z.string() },
    (a, r) => ({ cmds: [{ op: 'setCladeLabel', key: keyOfNode(r, mrca(r, a.taxa)), text: a.text || null }] }),
  );

  styleTool(
    'set_display',
    '显示设置',
    '修改树图的显示设置。可选项：layout(rectangular|circular)、branchLengths(scaled|cladogram)、ladderize(none|up|down)、showSupport、supportThreshold(0-100)、showBranchLengths、showScale、italic（学名斜体）、fontSize(6-48)、lineWidth(0.25-10)、width(100-4000)、rowHeight(6-80)、maxLabelLength（物种名最长显示字符数，0 表示不限，默认 60）、legend（注释图例）。',
    {
      options: z
        .object({
          layout: z.enum(['rectangular', 'circular']).optional(),
          branchLengths: z.enum(['scaled', 'cladogram']).optional(),
          ladderize: z.enum(['none', 'up', 'down']).optional(),
          showSupport: z.boolean().optional(),
          supportThreshold: z.number().optional(),
          showBranchLengths: z.boolean().optional(),
          showScale: z.boolean().optional(),
          italic: z.boolean().optional(),
          fontSize: z.number().optional(),
          lineWidth: z.number().optional(),
          width: z.number().optional(),
          rowHeight: z.number().optional(),
          maxLabelLength: z.number().optional(),
          legend: z.boolean().optional(),
        })
        .passthrough()
        .describe('要修改的设置'),
    },
    (a) => {
      const KNOWN = ['layout', 'branchLengths', 'ladderize', 'showSupport', 'supportThreshold', 'showBranchLengths', 'showScale', 'italic', 'fontSize', 'lineWidth', 'width', 'rowHeight', 'maxLabelLength', 'legend'];
      const unknown = Object.keys(a.options ?? {}).filter((k) => !KNOWN.includes(k));
      if (unknown.length) throw new UserError(`不认识的设置项：${unknown.join('、')}。可用的设置项：${KNOWN.join('、')}（注意大小写，如 fontSize）。`);
      const cmds: StyleCommand[] = Object.entries(a.options ?? {})
        .filter(([, v]) => v !== undefined)
        .map(([key, value]) => ({ op: 'setOption', key: key as any, value }));
      if (!cmds.length) throw new UserError('没有要修改的设置。');
      return { cmds };
    },
  );

  server.registerTool(
    'search_ncbi',
    {
      title: '在 NCBI 中搜索序列',
      description:
        '按关键词在 NCBI 搜索（不修改项目），返回登录号、物种、标题和长度，再用 fetch_ncbi 下载选中的登录号。term 使用 NCBI 检索语法，例如 "Passer montanus COI" 或 "Aves[Organism] AND COI[Gene] AND 600:700[SLEN]"。',
      inputSchema: { term: z.string().min(1), database: z.enum(['nuccore', 'protein']).optional(), max_results: z.number().int().min(1).max(200).optional() },
    },
    wrap(async (a: { term: string; database?: 'nuccore' | 'protein'; max_results?: number }) => {
      const r = await service.searchNcbi(a.term, a.database ?? 'nuccore', a.max_results ?? 20);
      return { total: r.total, returned: r.hits.length, hits: r.hits };
    }),
  );

  server.registerTool(
    'fetch_ncbi',
    {
      title: '从 NCBI 下载序列',
      description: '按 GenBank / RefSeq 登录号从 NCBI 下载序列并导入项目（最多 500 个；不知道登录号时先用 search_ncbi）。name_style：organism_accession（物种名 + 登录号，默认）、accession、title。mode：replace 或 append。',
      inputSchema: {
        project_id: pid,
        accessions: z.array(z.string()).min(1),
        database: z.enum(['nuccore', 'protein']).optional(),
        name_style: z.enum(['organism_accession', 'accession', 'title']).optional(),
        mode: z.enum(['replace', 'append']).optional(),
        wait_seconds: z.number().optional(),
      },
    },
    wrap(async (a: { project_id: string; accessions: string[]; database?: 'nuccore' | 'protein'; name_style?: 'organism_accession' | 'accession' | 'title'; mode?: 'replace' | 'append'; wait_seconds?: number }) => {
      const j = service.startFetchNcbi(a.project_id, a.accessions.join('\n'), a.database ?? 'nuccore', a.name_style ?? 'organism_accession', a.mode ?? 'replace', AI);
      const r: any = await waitAndReport(j.id, a.wait_seconds ?? 300);
      const job = service.jobs.get(j.id);
      return { ...r, note: job?.note, project: undefined, sequences: service.summary(a.project_id).dataset?.count };
    }),
  );

  server.registerTool(
    'import_metadata',
    {
      title: '导入注释表',
      description:
        '导入物种注释表（CSV / TSV）：第一列是物种名（与树上的原名或改过的显示名称对应，大小写、空格和下划线不敏感，GenBank 登录号也能匹配），其余列是属性，如地区、宿主、年份。导入后可以用 color_by_column 按某列上色，用 set_strips 显示色带。',
      inputSchema: { project_id: pid, file_path: z.string().optional(), content: z.string().optional(), file_name: z.string().optional() },
    },
    wrap(({ project_id, file_path, content, file_name }: { project_id: string; file_path?: string; content?: string; file_name?: string }) => {
      let text = content;
      let name = file_name;
      if (file_path) {
        const p = resolve(file_path);
        if (!existsSync(p) || !statSync(p).isFile()) throw new UserError(`找不到文件：${file_path}`);
        if (statSync(p).size > MAX_IMPORT_BYTES) throw new UserError('文件太大了。');
        text = readFileSync(p, 'utf8');
        name = name ?? basename(p);
      }
      if (!text) throw new UserError('请提供 file_path 或 content。');
      const r = service.importMetadata(project_id, text, name ?? '注释表', AI);
      return { columns: r.columns, rows: r.rows, matched: `${r.matched}/${r.total}`, unmatched_taxa: r.unmatchedTaxa.slice(0, 20), unused_rows: r.unusedRows.slice(0, 20) };
    }),
  );

  server.registerTool(
    'color_by_column',
    {
      title: '按注释列上色',
      description: '按注释表的某一列给物种上色（分类数据用离散配色，数值用渐变色，可用 scale 指定），同一组成员构成的分支也会上色（branches=false 只给物种名上色）。column 为空字符串表示取消。手动设置的颜色优先。',
      inputSchema: {
        project_id: pid,
        column: z.string(),
        branches: z.boolean().optional(),
        scale: z.enum(['auto', 'categorical', 'numeric']).optional().describe('auto（默认）：全是数字且不同值超过 8 个、或至少 4 个且含小数时用渐变色，否则分类配色'),
      },
    },
    wrap(({ project_id, column, branches, scale }: { project_id: string; column: string; branches?: boolean; scale?: 'auto' | 'categorical' | 'numeric' }) => {
      const p = service.store.read(project_id);
      if (column && !p.metadata?.columns.includes(column)) throw new UserError(`注释表中没有“${column}”。可用的列：${p.metadata?.columns.join('、') ?? '（未导入注释表）'}`);
      const cmds: StyleCommand[] = [{ op: 'setColorBy', column: column || null, target: branches === false ? 'label' : 'both' }];
      if (column && scale) cmds.push({ op: 'setColumnKind', column, kind: scale });
      service.style(project_id, cmds, AI);
      const cats = column ? service.metadataCategories(project_id, column) : null;
      return { done: true, scale: cats, warnings: service.render(project_id).result.warnings };
    }),
  );

  server.registerTool(
    'set_strips',
    {
      title: '设置色带',
      description:
        '在物种名右侧显示注释表中这些列的色带（最多 8 列，空数组表示隐藏），并自动生成图例。titles 可把列名改成图上显示的标题（如 {"Elevation_m": "海拔 (m)"}），用于色带表头和图例；标题为空字符串时恢复原列名。',
      inputSchema: {
        project_id: pid,
        columns: z.array(z.string()),
        titles: z.record(z.string(), z.string()).optional().describe('列名 → 显示标题（色带表头和图例用）'),
      },
    },
    wrap(({ project_id, columns, titles }: { project_id: string; columns: string[]; titles?: Record<string, string> }) => {
      const p = service.store.read(project_id);
      const bad = [...columns, ...Object.keys(titles ?? {})].filter((c) => !p.metadata?.columns.includes(c));
      if (bad.length) throw new UserError(`注释表中没有：${[...new Set(bad)].join('、')}`);
      const cmds: StyleCommand[] = [{ op: 'setStrips', columns }];
      for (const [column, title] of Object.entries(titles ?? {})) cmds.push({ op: 'setColumnTitle', column, title: title || null });
      service.style(project_id, cmds, AI);
      return { done: true, titles: service.store.read(project_id).style.columnTitles };
    }),
  );

  server.registerTool(
    'undo',
    { title: '撤销', description: '撤销上一次树图修改。', inputSchema: { project_id: pid } },
    wrap(({ project_id }: { project_id: string }) => {
      const before = service.store.read(project_id).history.find((h) => !/^(撤销|重做)/.test(h.text));
      const p = service.undo(project_id, AI);
      return { done: true, last_change_before_undo: before?.text, remaining_undo_steps: p.undo.length };
    }),
  );

  server.registerTool(
    'export_figure',
    {
      title: '导出树图',
      description:
        '把当前树图导出为 SVG（矢量图，可在 Illustrator/Inkscape 中编辑）或 PNG（按 dpi 和宽度换算像素）。output_path 以 .svg 或 .png 结尾，相对路径保存在导出文件夹（默认“下载”）。不给 output_path 时只返回预览图片，供你检查效果。',
      inputSchema: {
        project_id: pid,
        output_path: z.string().optional().describe('保存路径，以 .svg 或 .png 结尾'),
        width_mm: z.number().min(20).max(1000).optional().describe('仅 PNG：图片宽度（毫米），默认 174（期刊双栏）；单栏常用 84'),
        dpi: z.number().min(72).max(1200).optional().describe('仅 PNG：分辨率，默认 300'),
        preview: z.boolean().optional().describe('是否同时返回一张预览图片（默认 true）'),
        overwrite: z.boolean().optional().describe('文件已存在时是否覆盖，默认否'),
      },
    },
    async (a: { project_id: string; output_path?: string; width_mm?: number; dpi?: number; preview?: boolean; overwrite?: boolean }) => {
      try {
        const { result, tree, project } = service.render(a.project_id);
        const warnings = [...result.warnings, ...service.treeNotes(project, tree)];
        const info: Record<string, unknown> = { width: result.width, height: result.height, taxa: result.leafOrder.length, rooting: result.rootNote, warnings };
        if (a.output_path) {
          const out = outPath(a.output_path, ['.svg', '.png'], a.overwrite);
          if (extname(out).toLowerCase() === '.png') {
            const mm = a.width_mm ?? 174;
            const dpi = a.dpi ?? 300;
            const px = Math.round((mm / 25.4) * dpi);
            writeOut(out, svgToPngBuffer(result.svg, px, dpi));
            Object.assign(info, { saved: out, pixels: `${px}×${Math.round((px * result.height) / result.width)}`, width_mm: mm, dpi });
            const pt = (project.style.fontSize * mm) / 25.4 * 72 / result.width;
            if (pt < 6) warnings.push(`按 ${mm} mm 宽度打印时，物种名约 ${pt.toFixed(1)} pt，偏小（期刊一般要求 ≥ 6 pt）。可以加大 fontSize 或减小 width。`);
          } else {
            writeOut(out, result.svg);
            info.saved = out;
          }
        }
        const content: any[] = [{ type: 'text', text: JSON.stringify(info, null, 2) }];
        if (a.preview !== false) {
          try {
            const w = Math.min(1000, Math.max(400, result.width));
            content.push({ type: 'image', data: svgToPngBuffer(result.svg, w).toString('base64'), mimeType: 'image/png' });
          } catch (e) {
            if (!a.output_path) throw e;
          }
        }
        return { content };
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'rename_taxa',
    {
      title: '批量修改显示名称',
      description:
        '批量修改物种在图上显示的名称（不改原始数据，可撤销）。rule：strip_accession（去掉登录号）、species_only（只保留“属名 种加词”）、underscores（下划线换空格）、replace（查找 find 替换为 replace，regex=true 时按正则）、mapping（给 mapping：原名或当前显示名 → 新名）、reset（全部恢复原名）。preview=true 只返回将要发生的变化。',
      inputSchema: {
        project_id: pid,
        rule: z.enum(['strip_accession', 'species_only', 'underscores', 'replace', 'mapping', 'reset']),
        find: z.string().optional(),
        replace: z.string().optional(),
        regex: z.boolean().optional(),
        mapping: z.record(z.string(), z.string()).optional(),
        preview: z.boolean().optional(),
      },
    },
    wrap((a: { project_id: string; rule: string; find?: string; replace?: string; regex?: boolean; mapping?: Record<string, string>; preview?: boolean }) => {
      const rule: RenameRule =
        a.rule === 'strip_accession'
          ? { kind: 'stripAccession' }
          : a.rule === 'species_only'
            ? { kind: 'speciesOnly' }
            : a.rule === 'underscores'
              ? { kind: 'underscores' }
              : a.rule === 'replace'
                ? { kind: 'replace', find: a.find ?? '', replace: a.replace ?? '', regex: a.regex }
                : a.rule === 'mapping'
                  ? { kind: 'table', text: Object.entries(a.mapping ?? {}).map(([k, v]) => `${k}\t${v}`).join('\n') }
                  : { kind: 'reset' };
      if (a.rule === 'mapping' && !Object.keys(a.mapping ?? {}).length) throw new UserError('rule=mapping 时请提供 mapping，例如 {"Homo sapiens NC_012920.1": "Human"}。');
      const r = service.renameTaxa(a.project_id, rule, !!a.preview, AI);
      return { ...r, changes: r.changes.slice(0, 50), applied: !a.preview && r.changed > 0 };
    }),
  );

  server.registerTool(
    'import_tree',
    {
      title: '导入树',
      description:
        '导入 Newick 或 NEXUS 格式的树（file_path 或 content），成为当前显示的树；没有指定过定根方式时按文件中的根显示。物种名应与项目中的序列名一致；只差下划线/空格或大小写时会自动对应到序列名，对不上的会在 warnings 中列出（没有序列也可以单独导入树来画图）。支持 IQ-TREE 的“SH-aLRT/UFBoot”双值标签和 FigTree/MrBayes/BEAST 的 [&label=…]、[&prob=…]、[&posterior=…] 注释。',
      inputSchema: {
        project_id: pid,
        file_path: z.string().optional(),
        content: z.string().optional(),
        name: z.string().optional(),
        support: z.number().int().min(1).optional().describe('节点上有多组支持度（如“85.3/95”）时显示第几组，从 1 开始；默认显示最后一个值（IQ-TREE 约定为 UFBoot）'),
      },
    },
    wrap(({ project_id, file_path, content, name, support }: { project_id: string; file_path?: string; content?: string; name?: string; support?: number }) => {
      let text = content;
      let fname = name;
      if (file_path) {
        const p = resolve(file_path);
        if (!existsSync(p) || !statSync(p).isFile()) throw new UserError(`找不到文件：${file_path}`);
        if (statSync(p).size > MAX_IMPORT_BYTES) throw new UserError('文件太大了。');
        text = readFileSync(p, 'utf8');
        fname = fname ?? basename(p);
      }
      if (!text) throw new UserError('请提供 file_path 或 content。');
      const r = service.importTreeReport(project_id, text, fname ?? '导入的树', AI, { support });
      return {
        tree_id: r.tree.id,
        name: r.tree.name,
        taxa: r.tree.nTaxa,
        warnings: r.warnings,
        support_sets: r.supportSets.map((x, i) => ({ index: i + 1, name: x.name, shown: x.id === r.supportChoice })),
      };
    }),
  );

  server.registerTool(
    'export_newick',
    { title: '导出 Newick', description: '导出当前树的 Newick 文本（含支持度）。', inputSchema: { project_id: pid, display_names: z.boolean().optional() }, annotations: { readOnlyHint: true } },
    wrap(({ project_id, display_names }: { project_id: string; display_names?: boolean }) => service.exportNewick(project_id, { displayNames: display_names })),
  );

  server.registerTool(
    'get_methods',
    {
      title: '生成方法描述',
      description: '根据实际使用的软件、版本和参数，生成论文“方法”部分的文字和参考文献。',
      inputSchema: { project_id: pid, lang: z.enum(['zh', 'en']).optional() },
      annotations: { readOnlyHint: true },
    },
    wrap(({ project_id, lang }: { project_id: string; lang?: 'zh' | 'en' }) => service.methods(project_id, lang ?? 'zh')),
  );

  return server;
}

