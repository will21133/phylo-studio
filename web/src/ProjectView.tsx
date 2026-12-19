import { useCallback, useEffect, useRef, useState } from 'react';
import { api, download, readFileText, safeFileName, type Info, type Job, type Summary } from './api.ts';
import { Button, Notice, Progress, useDialog, useToast, timeAgo, copyText } from './ui.tsx';
import { AlignmentView } from './AlignmentView.tsx';
import { TreeEditor } from './TreeEditor.tsx';

export type Step = 'data' | 'align' | 'build' | 'tree' | 'export';

const STEP_LABEL: Record<Step, string> = {
  data: '数据',
  align: '比对',
  build: '建树',
  tree: '树图',
  export: '方法与导出',
};

export function ProjectView({ id, step, info, onStep }: { id: string; step: Step; info: Info | null; onStep: (s: Step) => void }) {
  const [s, setS] = useState<Summary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [version, setVersion] = useState(0);
  const lastRev = useRef<number>(-1);
  const watchedJob = useRef<string | null>(null);
  const toast = useToast();
  const dialog = useDialog();

  const reload = useCallback(async () => {
    try {
      const x = await api.get(id);
      setS(x);
      setVersion((v) => v + 1);
      setError(null);
    } catch (e: any) {
      setError(e.message);
    }
  }, [id]);

  // 轮询：文件有变化（包括 AI 通过 MCP 做的修改）就刷新；跟踪后台任务
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const r = await api.rev(id);
        if (!alive) return;
        if (r.rev !== lastRev.current) {
          lastRev.current = r.rev;
          await reload();
        }
        if (r.job) {
          watchedJob.current = r.job.id;
          setJob(r.job);
        } else if (watchedJob.current) {
          const done = await api.job(watchedJob.current).catch(() => null);
          watchedJob.current = null;
          setJob(null);
          if (done?.status === 'failed') toast.error(done.error ?? '任务失败');
          else if (done?.status === 'done') toast.ok(`${done.title}完成`);
          await reload();
        }
      } catch {
        /* 服务暂时不可用，下次再试 */
      }
    };
    tick();
    const t = setInterval(tick, 1000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [id, reload]);

  const onJobStarted = (j: Job) => {
    watchedJob.current = j.id;
    setJob(j);
  };

  // 撤销 / 重做快捷键
  useEffect(() => {
    const k = async (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        try {
          if (e.shiftKey) await api.redo(id);
          else await api.undo(id);
          await reload();
        } catch (err) {
          toast.error(err);
        }
      }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [id, reload]);

  if (error && !s) {
    return (
      <main className="page">
        <Notice kind="warn">{error}</Notice>
        <a href="#/">← 返回项目列表</a>
      </main>
    );
  }
  if (!s) return <main className="page muted">加载中…</main>;

  const done: Record<Step, boolean> = {
    data: !!s.dataset,
    align: !!s.alignment && !s.alignment.stale,
    build: s.trees.length > 0,
    tree: s.trees.length > 0,
    export: false,
  };

  return (
    <div className="project">
      <aside className="sidebar">
        <a href="#/" className="back">
          ← 所有项目
        </a>
        <div className="project-name" title="点击改名" onClick={async () => {
          const n = await dialog.ask({ title: '项目名称', input: s.name, okText: '保存' });
          if (n && n.trim() !== s.name) {
            try {
              await api.rename(id, n);
              await reload();
            } catch (e) {
              toast.error(e);
            }
          }
        }}>
          {s.name} <span className="muted small">✎</span>
        </div>
        <nav className="steps">
          {(Object.keys(STEP_LABEL) as Step[]).map((k, i) => (
            <button key={k} className={`step${step === k ? ' active' : ''}`} onClick={() => onStep(k)}>
              <span className={`step-num${done[k] ? ' done' : ''}`}>{done[k] ? '✓' : i + 1}</span>
              {STEP_LABEL[k]}
            </button>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div className="row gap">
            <Button small kind="ghost" disabled={!s.canUndo} title="撤销（⌘Z）" onClick={async () => (await api.undo(id), reload())}>
              ↶ 撤销
            </Button>
            <Button small kind="ghost" disabled={!s.canRedo} title="重做（⇧⌘Z）" onClick={async () => (await api.redo(id), reload())}>
              ↷ 重做
            </Button>
          </div>
          <details className="history">
            <summary>操作记录</summary>
            <ul>
              {s.history.slice(0, 40).map((h, i) => (
                <li key={i}>
                  <span className={h.source === 'ai' ? 'tag tag-ai' : 'tag'}>{h.source === 'ai' ? 'AI' : '我'}</span> {h.text}
                  <div className="muted small">{timeAgo(h.at)}</div>
                </li>
              ))}
            </ul>
          </details>
        </div>
      </aside>
      <main className={`content${step === 'tree' ? ' content-full' : ''}`}>
        {job && (
          <div className="jobbar">
            <Progress value={job.progress} label={`${job.title}：${job.message}`} onCancel={async () => {
              try {
                await api.cancel(job.id);
                toast.info('已取消');
              } catch (e) {
                toast.error(e);
              }
            }} />
          </div>
        )}
        {step === 'data' && <DataStep s={s} reload={reload} next={() => onStep(s.alignment && !s.alignment.stale ? 'build' : 'align')} busy={!!job} />}
        {step === 'align' && <AlignStep s={s} info={info} busy={!!job} onJob={onJobStarted} next={() => onStep('build')} version={version} goData={() => onStep('data')} />}
        {step === 'build' && <BuildStep s={s} info={info} busy={!!job} onJob={onJobStarted} reload={reload} next={() => onStep('tree')} goAlign={() => onStep('align')} />}
        {step === 'tree' && <TreeEditor s={s} version={version} reload={reload} goBuild={() => onStep('build')} />}
        {step === 'export' && <ExportStep s={s} />}
      </main>
      {dialog.node}
    </div>
  );
}

// ---------------- 数据 ----------------

function DataStep({ s, reload, next, busy }: { s: Summary; reload: () => Promise<void>; next: () => void; busy: boolean }) {
  const toast = useToast();
  const dialog = useDialog();
  const [drag, setDrag] = useState(false);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const treeRef = useRef<HTMLInputElement>(null);
  const [lengths, setLengths] = useState<Map<string, number>>(new Map());

  useEffect(() => {
    if (!s.dataset) return;
    api.sequences(s.id).then((r) => setLengths(new Map(r.dataset.map((x) => [x.name, x.seq.replace(/[-?]/g, '').length]))));
  }, [s.id, s.dataset?.count, s.dataset?.sourceName, s.rev]);

  const importFile = async (f: File) => {
    if (s.dataset) {
      const ok = await dialog.ask({ title: '替换数据', message: `导入“${f.name}”会替换现有的 ${s.dataset.count} 条序列（已建好的树会保留）。继续吗？`, okText: '替换' });
      if (!ok) return;
    }
    try {
      const text = await readFileText(f);
      const looksTree = /^\s*\(/.test(text) || /begin\s+trees/i.test(text);
      if (looksTree) {
        await api.importTree(s.id, text, f.name);
        toast.ok('已导入树');
      } else {
        const r = await api.importSeqs(s.id, text, f.name);
        setWarnings(r.warnings);
        toast.ok(`已导入 ${r.count} 条序列${r.aligned ? '（已是比对好的数据）' : ''}`);
      }
      setSelected(new Set());
      await reload();
    } catch (e) {
      toast.error(e);
    }
  };

  const names = s.dataset?.names ?? [];
  const shown = filter ? names.filter((n) => n.toLowerCase().includes(filter.toLowerCase())) : names;

  return (
    <div className="page">
      <h1>数据</h1>
      <div
        className={`dropzone${drag ? ' drag' : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDrag(true);
        }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDrag(false);
          const f = e.dataTransfer.files?.[0];
          if (f && !busy) importFile(f);
        }}
        onClick={() => !busy && fileRef.current?.click()}
        role="button"
        tabIndex={0}
      >
        <div className="dropzone-icon">⇪</div>
        <div>
          <strong>把序列文件拖到这里</strong>，或点击选择文件
        </div>
        <div className="muted small">支持 FASTA、PHYLIP、NEXUS、MEGA (.meg)；也可以直接导入已有的树（Newick / NEXUS 树文件）</div>
        <input ref={fileRef} type="file" hidden onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) importFile(f);
        }} />
      </div>
      <div className="row gap" style={{ marginTop: 12 }}>
        <Button kind="ghost" small disabled={busy} onClick={async () => {
          if (s.dataset && !(await dialog.ask({ title: '载入示例数据', message: '会替换现有的序列。继续吗？', okText: '继续' }))) return;
          const r = await api.example(s.id);
          toast.ok(`已载入示例数据（${r.count} 条模拟序列）`);
          await reload();
        }}>
          使用示例数据
        </Button>
        <Button kind="ghost" small onClick={() => treeRef.current?.click()}>
          只导入一棵树
        </Button>
        <input ref={treeRef} type="file" hidden onChange={async (e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (!f) return;
          try {
            await api.importTree(s.id, await readFileText(f), f.name);
            toast.ok('已导入树');
            await reload();
          } catch (err) {
            toast.error(err);
          }
        }} />
      </div>

      {warnings.length > 0 && (
        <Notice kind="warn">
          {warnings.slice(0, 5).map((w, i) => (
            <div key={i}>{w}</div>
          ))}
          {warnings.length > 5 && <div>……还有 {warnings.length - 5} 条提示</div>}
        </Notice>
      )}

      {s.dataset && (
        <section className="card" style={{ marginTop: 20 }}>
          <div className="row between wrap">
            <div>
              <strong>{s.dataset.sourceName}</strong>
              <div className="muted small">
                {s.dataset.count} 条{s.dataset.type === 'dna' ? 'DNA' : '蛋白质'}序列 · 长度 {s.dataset.minLength === s.dataset.maxLength ? s.dataset.minLength : `${s.dataset.minLength}–${s.dataset.maxLength}`} · {s.dataset.format} 格式
              </div>
            </div>
            <div className="row gap">
              <input className="input input-small" placeholder="搜索序列名" value={filter} onChange={(e) => setFilter(e.target.value)} />
              <Button small kind="danger" disabled={selected.size === 0 || busy} onClick={async () => {
                const ok = await dialog.ask({ title: '删除序列', message: `从数据中删除选中的 ${selected.size} 条序列？（之后可以重新导入文件恢复）`, danger: true, okText: '删除' });
                if (!ok) return;
                await api.removeSeqs(s.id, [...selected]);
                setSelected(new Set());
                toast.ok('已删除');
                await reload();
              }}>
                删除选中（{selected.size}）
              </Button>
            </div>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th style={{ width: 32 }}>
                    <input type="checkbox" aria-label="全选" checked={shown.length > 0 && shown.every((n) => selected.has(n))} onChange={(e) => {
                      const x = new Set(selected);
                      for (const n of shown) e.target.checked ? x.add(n) : x.delete(n);
                      setSelected(x);
                    }} />
                  </th>
                  <th>#</th>
                  <th>序列名</th>
                  <th style={{ textAlign: 'right' }}>长度</th>
                </tr>
              </thead>
              <tbody>
                {shown.slice(0, 2000).map((n) => {
                  const len = lengths.get(n);
                  const short = len !== undefined && s.dataset!.maxLength > 0 && len < s.dataset!.maxLength * 0.5;
                  return (
                    <tr key={n} className={selected.has(n) ? 'sel' : ''}>
                      <td>
                        <input type="checkbox" aria-label={`选择 ${n}`} checked={selected.has(n)} onChange={(e) => {
                          const x = new Set(selected);
                          e.target.checked ? x.add(n) : x.delete(n);
                          setSelected(x);
                        }} />
                      </td>
                      <td className="muted">{names.indexOf(n) + 1}</td>
                      <td className="ellipsis">{n}</td>
                      <td style={{ textAlign: 'right' }}>
                        {len ?? ''}
                        {short && <span className="warn small" title="比最长的序列短一半以上，可能是部分序列"> 偏短</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {shown.length > 2000 && <p className="muted small">只显示前 2000 条。</p>}
          </div>
          <div className="row end" style={{ marginTop: 12 }}>
            <Button kind="primary" onClick={next}>
              下一步 →
            </Button>
          </div>
        </section>
      )}
      {dialog.node}
    </div>
  );
}

// ---------------- 比对 ----------------

function AlignStep({ s, info, busy, onJob, next, version, goData }: { s: Summary; info: Info | null; busy: boolean; onJob: (j: Job) => void; next: () => void; version: number; goData: () => void }) {
  const toast = useToast();
  const hasMafft = !!info?.engines.find((e) => e.name === 'mafft')?.path;
  const [method, setMethod] = useState<'mafft' | 'builtin'>('mafft');
  useEffect(() => {
    if (info) setMethod(hasMafft ? 'mafft' : 'builtin');
  }, [info, hasMafft]);

  if (!s.dataset) {
    return (
      <div className="page">
        <h1>比对</h1>
        <div className="empty">
          还没有导入序列。<Button kind="primary" onClick={goData}>去导入数据</Button>
        </div>
      </div>
    );
  }
  const a = s.alignment;
  const start = async () => {
    try {
      onJob(await api.align(s.id, method));
    } catch (e) {
      toast.error(e);
    }
  };
  return (
    <div className="page">
      <h1>比对</h1>
      <p className="muted">把序列对齐，让相同位置的碱基（或氨基酸）排在同一列，这是建树的前提。</p>
      {a?.method === 'input' && !a.stale && <Notice kind="ok">导入的数据已经是比对好的（所有序列长度相同），可以直接建树。如果不确定，也可以重新比对。</Notice>}
      {a?.stale && <Notice kind="warn">序列数据改过了，需要重新比对。</Notice>}
      <div className="choice-grid">
        <label className={`choice${method === 'mafft' ? ' on' : ''}${!hasMafft ? ' disabled' : ''}`}>
          <input type="radio" name="am" checked={method === 'mafft'} disabled={!hasMafft} onChange={() => setMethod('mafft')} />
          <div>
            <strong>MAFFT</strong> <span className="badge">推荐</span>
            <div className="muted small">学术界最常用的比对工具之一，自动选择合适的策略。{!hasMafft && '（未安装）'}</div>
          </div>
        </label>
        <label className={`choice${method === 'builtin' ? ' on' : ''}`}>
          <input type="radio" name="am" checked={method === 'builtin'} onChange={() => setMethod('builtin')} />
          <div>
            <strong>内置比对</strong>
            <div className="muted small">不需要安装任何东西，适合几十条、几千个碱基以内的小数据。</div>
          </div>
        </label>
      </div>
      <div className="row gap" style={{ margin: '16px 0' }}>
        <Button kind="primary" disabled={busy} onClick={start}>
          {a && a.method !== 'input' ? '重新比对' : '开始比对'}
        </Button>
        {a && !a.stale && (
          <Button onClick={next} disabled={busy}>
            下一步：建树 →
          </Button>
        )}
      </div>
      {a && (
        <section className="card">
          <div className="row between wrap">
            <div>
              <strong>比对结果</strong>{' '}
              <span className="muted small">
                {a.method === 'mafft' ? `MAFFT ${a.engineVersion ?? ''}` : a.method === 'builtin' ? '内置比对' : '导入的比对'} · 长度 {a.length} · 变异位点 {a.variableSites} · 含缺口的列 {a.gapColumns}
              </span>
            </div>
            <Button small onClick={async () => download(`${safeFileName(s.name)}_比对.fasta`, await api.alignmentFasta(s.id))}>
              导出比对（FASTA）
            </Button>
          </div>
          <AlignmentView projectId={s.id} version={version} />
        </section>
      )}
    </div>
  );
}

// ---------------- 建树 ----------------

function BuildStep({ s, info, busy, onJob, reload, next, goAlign }: { s: Summary; info: Info | null; busy: boolean; onJob: (j: Job) => void; reload: () => Promise<void>; next: () => void; goAlign: () => void }) {
  const toast = useToast();
  const dialog = useDialog();
  const hasIq = !!info?.engines.find((e) => e.name === 'iqtree')?.path;
  const isProtein = s.dataset?.type === 'protein';
  const [method, setMethod] = useState<'iqtree' | 'nj'>('iqtree');
  const [iqModel, setIqModel] = useState('MFP');
  const [boot, setBoot] = useState<'ufboot' | 'standard' | 'none'>('ufboot');
  const [reps, setReps] = useState(1000);
  const [njModel, setNjModel] = useState<'p' | 'jc69' | 'k2p' | 'poisson'>(isProtein ? 'poisson' : 'k2p');
  const [gaps, setGaps] = useState<'pairwise' | 'complete'>('pairwise');
  const [njReps, setNjReps] = useState(500);
  const [seed, setSeed] = useState(() => Math.floor(Math.random() * 900000) + 100000);
  const [adv, setAdv] = useState(false);
  useEffect(() => {
    if (info && !hasIq) setMethod('nj');
  }, [info, hasIq]);
  useEffect(() => {
    setNjModel(isProtein ? 'poisson' : 'k2p');
  }, [isProtein]);
  useEffect(() => {
    if (boot === 'ufboot' && reps < 1000) setReps(1000);
    if (boot === 'standard' && reps > 1000) setReps(100);
  }, [boot]);

  if (!s.alignment || s.alignment.stale) {
    return (
      <div className="page">
        <h1>建树</h1>
        <div className="empty">
          {s.dataset ? '序列还没有比对。' : '还没有导入序列。'}
          <Button kind="primary" onClick={goAlign}>去比对</Button>
        </div>
        <TreeList s={s} reload={reload} next={next} dialog={dialog} />
        {dialog.node}
      </div>
    );
  }
  const n = s.dataset?.count ?? 0;
  const start = async () => {
    const params =
      method === 'iqtree'
        ? { method, model: iqModel.trim() || 'MFP', bootstrap: boot, replicates: boot === 'none' ? 0 : reps, seed }
        : { method, model: njModel, gaps, replicates: njReps, seed };
    try {
      onJob(await api.build(s.id, params));
    } catch (e) {
      toast.error(e);
    }
  };
  return (
    <div className="page">
      <h1>建树</h1>
      <div className="choice-grid">
        <label className={`choice${method === 'iqtree' ? ' on' : ''}${!hasIq ? ' disabled' : ''}`}>
          <input type="radio" name="bm" checked={method === 'iqtree'} disabled={!hasIq} onChange={() => setMethod('iqtree')} />
          <div>
            <strong>最大似然法（IQ-TREE）</strong> <span className="badge">推荐</span>
            <div className="muted small">目前发表论文最常用的方法。自动选择最合适的进化模型，并计算分支可信度。{!hasIq && '（未安装）'}</div>
          </div>
        </label>
        <label className={`choice${method === 'nj' ? ' on' : ''}`}>
          <input type="radio" name="bm" checked={method === 'nj'} onChange={() => setMethod('nj')} />
          <div>
            <strong>邻接法（NJ）</strong>
            <div className="muted small">速度快，适合快速查看大致关系或教学演示。</div>
          </div>
        </label>
      </div>
      <button className="link" onClick={() => setAdv(!adv)}>
        {adv ? '▾' : '▸'} 高级设置
      </button>
      {adv && (
        <div className="card form-grid">
          {method === 'iqtree' ? (
            <>
              <label>
                进化模型
                <select className="input" value={['MFP', 'GTR+G', 'HKY+G', 'JC', 'LG+G', 'WAG+G', 'JTT+G'].includes(iqModel) ? iqModel : 'custom'} onChange={(e) => setIqModel(e.target.value === 'custom' ? '' : e.target.value)}>
                  <option value="MFP">自动选择（推荐）</option>
                  {!isProtein && <option value="GTR+G">GTR+G</option>}
                  {!isProtein && <option value="HKY+G">HKY+G</option>}
                  {!isProtein && <option value="JC">JC</option>}
                  {isProtein && <option value="LG+G">LG+G</option>}
                  {isProtein && <option value="WAG+G">WAG+G</option>}
                  {isProtein && <option value="JTT+G">JTT+G</option>}
                  <option value="custom">自定义…</option>
                </select>
                {!['MFP', 'GTR+G', 'HKY+G', 'JC', 'LG+G', 'WAG+G', 'JTT+G'].includes(iqModel) && (
                  <input className="input" placeholder="例如 GTR+I+G" value={iqModel} onChange={(e) => setIqModel(e.target.value)} />
                )}
              </label>
              <label>
                分支可信度
                <select className="input" value={boot} onChange={(e) => setBoot(e.target.value as any)}>
                  <option value="ufboot">超快自展 UFBoot（推荐）</option>
                  <option value="standard">标准自展（慢）</option>
                  <option value="none">不计算</option>
                </select>
              </label>
              {boot !== 'none' && (
                <label>
                  自展次数
                  <input className="input" type="number" min={boot === 'ufboot' ? 1000 : 10} max={boot === 'ufboot' ? 100000 : 10000} value={reps} onChange={(e) => setReps(Number(e.target.value))} />
                </label>
              )}
            </>
          ) : (
            <>
              <label>
                距离模型
                <select className="input" value={njModel} onChange={(e) => setNjModel(e.target.value as any)}>
                  {!isProtein && <option value="k2p">Kimura 双参数 K2P（推荐）</option>}
                  {!isProtein && <option value="jc69">Jukes-Cantor JC69</option>}
                  {isProtein && <option value="poisson">Poisson 校正（推荐）</option>}
                  <option value="p">p-距离（不校正）</option>
                </select>
              </label>
              <label>
                缺口处理
                <select className="input" value={gaps} onChange={(e) => setGaps(e.target.value as any)}>
                  <option value="pairwise">成对删除（推荐）</option>
                  <option value="complete">完全删除</option>
                </select>
              </label>
              <label>
                自展次数（0 = 不做）
                <input className="input" type="number" min={0} max={10000} value={njReps} onChange={(e) => setNjReps(Number(e.target.value))} />
              </label>
            </>
          )}
          <label>
            随机数种子（用于复现）
            <input className="input" type="number" min={0} value={seed} onChange={(e) => setSeed(Number(e.target.value))} />
          </label>
        </div>
      )}
      {n < 4 && method === 'iqtree' && boot !== 'none' && <Notice kind="warn">序列少于 4 条，无法计算自展可信度，会自动跳过。</Notice>}
      <div className="row gap" style={{ margin: '16px 0' }}>
        <Button kind="primary" disabled={busy} onClick={start}>
          开始建树
        </Button>
        <span className="muted small">
          {method === 'iqtree' ? `${n} 条序列，预计需要几十秒到几分钟。` : `${n} 条序列，通常几秒钟。`}可以随时取消。
        </span>
      </div>
      <TreeList s={s} reload={reload} next={next} dialog={dialog} />
      {dialog.node}
    </div>
  );
}

function TreeList({ s, reload, next, dialog }: { s: Summary; reload: () => Promise<void>; next: () => void; dialog: ReturnType<typeof useDialog> }) {
  const toast = useToast();
  if (!s.trees.length) return null;
  return (
    <section className="card">
      <h3 style={{ marginTop: 0 }}>已有的树</h3>
      <table className="table">
        <thead>
          <tr>
            <th>名称</th>
            <th>方法</th>
            <th>模型</th>
            <th>用时</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {[...s.trees].reverse().map((t) => (
            <tr key={t.id} className={t.id === s.activeTreeId ? 'sel' : ''}>
              <td>
                {t.name} {t.id === s.activeTreeId && <span className="badge">当前</span>}
                {t.stale && <span className="warn small" title="这棵树是用旧的比对建的"> 基于旧数据</span>}
              </td>
              <td className="small">{t.source === 'imported' ? '导入' : t.params?.method === 'iqtree' ? `最大似然 · ${t.params.bootstrap === 'ufboot' ? `UFBoot ${t.params.replicates}` : t.params.bootstrap === 'standard' ? `自展 ${t.params.replicates}` : '无自展'}` : `NJ · ${t.params?.replicates ? `自展 ${t.params.replicates}` : '无自展'}`}</td>
              <td className="small">{t.bestModel ?? (t.params?.method === 'nj' ? ({ p: 'p-距离', jc69: 'JC69', k2p: 'K2P', poisson: 'Poisson' } as Record<string, string>)[t.params.model] ?? t.params.model : '—')}</td>
              <td className="small muted">{t.durationMs ? `${(t.durationMs / 1000).toFixed(1)} 秒` : '—'}</td>
              <td className="row gap end">
                <Button small kind={t.id === s.activeTreeId ? 'primary' : 'secondary'} onClick={async () => {
                  if (t.id !== s.activeTreeId) await api.setActiveTree(s.id, t.id);
                  await reload();
                  next();
                }}>
                  查看
                </Button>
                <Button small kind="ghost" onClick={async () => {
                  const n = await dialog.ask({ title: '重命名', input: t.name, okText: '保存' });
                  if (n) {
                    await api.renameTree(s.id, t.id, n);
                    await reload();
                  }
                }}>
                  改名
                </Button>
                <Button small kind="ghost" onClick={async () => {
                  if (!(await dialog.ask({ title: '删除树', message: `删除“${t.name}”？`, danger: true, okText: '删除' }))) return;
                  await api.deleteTree(s.id, t.id);
                  toast.ok('已删除');
                  await reload();
                }}>
                  删除
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

// ---------------- 方法与导出 ----------------

function ExportStep({ s }: { s: Summary }) {
  const toast = useToast();
  const [lang, setLang] = useState<'zh' | 'en'>('zh');
  const [m, setM] = useState<{ text: string; refs: string[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!s.trees.length) return;
    api.methods(s.id, lang).then((x) => {
      setM(x);
      setErr(null);
    }).catch((e) => setErr(e.message));
  }, [s.id, lang, s.rev]);

  if (!s.trees.length) {
    return (
      <div className="page">
        <h1>方法与导出</h1>
        <div className="empty">建好树以后，这里会自动生成论文“方法”部分的文字，并可以导出各种文件。</div>
      </div>
    );
  }
  const tree = s.trees.find((t) => t.id === s.activeTreeId);
  const full = m ? m.text + '\n\n' + (lang === 'zh' ? '参考文献' : 'References') + '\n' + m.refs.map((r, i) => `${i + 1}. ${r}`).join('\n') : '';
  return (
    <div className="page">
      <h1>方法与导出</h1>
      <section className="card">
        <div className="row between wrap">
          <h3 style={{ margin: 0 }}>方法描述（{tree?.name}）</h3>
          <div className="row gap">
            <div className="seg">
              <button className={lang === 'zh' ? 'on' : ''} onClick={() => setLang('zh')}>中文</button>
              <button className={lang === 'en' ? 'on' : ''} onClick={() => setLang('en')}>English</button>
            </div>
            <Button small onClick={async () => {
              await copyText(full);
              toast.ok('已复制');
            }}>
              复制
            </Button>
          </div>
        </div>
        {err && <Notice kind="warn">{err}</Notice>}
        {m && (
          <>
            <p className="methods">{m.text}</p>
            {m.refs.length > 0 && (
              <>
                <div className="muted small">{lang === 'zh' ? '参考文献' : 'References'}</div>
                <ol className="refs">
                  {m.refs.map((r, i) => (
                    <li key={i}>{r}</li>
                  ))}
                </ol>
              </>
            )}
            <p className="muted small">文字根据软件实际使用的方法、版本和参数自动生成。投稿前请对照期刊要求核对一遍。</p>
          </>
        )}
      </section>
      <section className="card">
        <h3 style={{ marginTop: 0 }}>导出文件</h3>
        <div className="row gap wrap">
          <Button onClick={async () => download(`${safeFileName(s.name)}.nwk`, await api.newick(s.id, false))}>树（Newick，原始名称）</Button>
          <Button onClick={async () => download(`${safeFileName(s.name)}_显示名称.nwk`, await api.newick(s.id, true))}>树（Newick，显示名称）</Button>
          {s.alignment && <Button onClick={async () => download(`${safeFileName(s.name)}_比对.fasta`, await api.alignmentFasta(s.id))}>比对（FASTA）</Button>}
        </div>
        <p className="muted small">树图（SVG / PNG）请在“树图”页面右上角导出，所见即所得。</p>
      </section>
    </div>
  );
}
