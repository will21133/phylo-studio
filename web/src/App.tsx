import { useEffect, useMemo, useRef, useState } from 'react';
import { api, readFileText, safeFileName, setDesktopMode, type Info, type ProjectSummaryItem } from './api.ts';
import { engineLabel } from './api.ts';
import {
  Button,
  Modal,
  useDialog,
  useToast,
  copyText,
  useSaver,
  useContextMenu,
  registerCommands,
  runCommand,
  matchKey,
  isTyping,
  formatTime,
  shortcut,
  isMac,
  type MenuItem,
} from './ui.tsx';
import { Icon } from './icons.tsx';
import { Workspace, type View } from './Workspace.tsx';

type Route = { page: 'home' } | { page: 'project'; id: string; view: View };
const VIEWS: View[] = ['sequences', 'alignment', 'distances', 'tree', 'compare', 'methods', 'history'];

function parseHash(): Route {
  const m = /^#\/p\/([a-z0-9]+)(?:\/([a-z]+))?/.exec(location.hash);
  if (m) return { page: 'project', id: m[1], view: (VIEWS.includes(m[2] as View) ? m[2] : 'sequences') as View };
  return { page: 'home' };
}

export function go(route: Route) {
  const h = route.page === 'home' ? '#/' : `#/p/${route.id}/${route.view}`;
  if (location.hash !== h) location.hash = h;
}

/** 快捷键 → 命令 */
const KEYMAP: [string, string, boolean?][] = [
  ['mod+n', 'newProject'],
  ['mod+o', 'openProject'],
  ['mod+i', 'import'],
  ['mod+shift+a', 'align'],
  ['mod+b', 'build'],
  ['mod+e', 'exportFigure'],
  ['mod+f', 'find', true],
  ['mod+0', 'fit'],
  ['mod+=', 'zoomIn'],
  ['mod+-', 'zoomOut'],
  ['mod+z', 'undo'],
  ['mod+shift+z', 'redo'],
  ['mod+y', 'redo'],
  ['mod+1', 'viewSequences'],
  ['mod+2', 'viewAlignment'],
  ['mod+3', 'viewTree'],
  ['mod+4', 'viewMethods'],
  ['mod+,', 'settings'],
  ['mod+\\', 'toggleSidebar'],
  ['backspace', 'deleteSelected'],
];

export function App() {
  const [route, setRoute] = useState<Route>(parseHash);
  const [info, setInfo] = useState<Info | null>(null);
  const [modal, setModal] = useState<null | 'settings' | 'help' | 'about' | 'ai'>(null);
  const toast = useToast();
  const dialog = useDialog();
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const h = () => setRoute(parseHash());
    window.addEventListener('hashchange', h);
    api
      .info()
      .then((i) => {
        setDesktopMode(i.desktop);
        setInfo(i);
      })
      .catch(() => toast.error('无法连接 Phylo Studio 服务。'));
    return () => window.removeEventListener('hashchange', h);
  }, []);

  const newProject = async () => {
    const name = await dialog.ask({ title: '新建项目', input: '未命名项目', okText: '创建' });
    if (!name) return;
    const p = await api.create(name);
    go({ page: 'project', id: p.id, view: 'sequences' });
  };
  const openExample = async () => {
    const p = await api.create('示例项目');
    await api.example(p.id);
    go({ page: 'project', id: p.id, view: 'sequences' });
  };

  useEffect(
    () =>
      registerCommands({
        newProject: () => newProject().catch(toast.error),
        openProject: () => fileRef.current?.click(),
        openExample: () => openExample().catch(toast.error),
        settings: () => setModal('settings'),
        help: () => setModal('help'),
        about: () => setModal('about'),
        connectAI: () => setModal('ai'),
        home: () => go({ page: 'home' }),
      }),
    [],
  );

  // 全局快捷键
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (document.querySelector('.modal-back')) return;
      for (const [combo, cmd, allowTyping] of KEYMAP) {
        if (!matchKey(e, combo)) continue;
        if (isTyping(e) && !allowTyping) return;
        if (runCommand(cmd)) e.preventDefault();
        return;
      }
      if (!isTyping(e) && e.key === '?') setModal('help');
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);

  return (
    <div className="app">
      {route.page === 'home' ? (
        <StartPage info={info} />
      ) : (
        <Workspace key={route.id} id={route.id} view={route.view} info={info} onView={(view) => go({ page: 'project', id: route.id, view })} />
      )}
      <input
        ref={fileRef}
        type="file"
        accept=".phylo,.json"
        hidden
        onChange={async (e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (!f) return;
          try {
            const p = await api.importProject(await readFileText(f));
            toast.ok(`已打开“${p.name}”`);
            go({ page: 'project', id: p.id, view: p.trees.length ? 'tree' : 'sequences' });
          } catch (err) {
            toast.error(err);
          }
        }}
      />
      {modal === 'settings' && <Settings info={info} onClose={() => setModal(null)} />}
      {modal === 'ai' && <ConnectAI info={info} onClose={() => setModal(null)} />}
      {modal === 'help' && <Help onClose={() => setModal(null)} />}
      {modal === 'about' && <About info={info} onClose={() => setModal(null)} />}
      {dialog.node}
    </div>
  );
}

// ---------------- 开始页 ----------------

function StartPage({ info }: { info: Info | null }) {
  const [items, setItems] = useState<ProjectSummaryItem[] | null>(null);
  const [q, setQ] = useState('');
  const [dragging, setDragging] = useState(false);
  const toast = useToast();
  const dialog = useDialog();
  const save = useSaver();
  const ctx = useContextMenu();
  const load = () => api.list().then(setItems).catch((e) => toast.error(e));
  useEffect(() => {
    load();
  }, []);
  const shown = useMemo(() => (items ?? []).filter((p) => !q || p.name.toLowerCase().includes(q.toLowerCase())), [items, q]);
  const open = (p: ProjectSummaryItem) => go({ page: 'project', id: p.id, view: p.nTrees ? 'tree' : 'sequences' });
  const menuFor = (p: ProjectSummaryItem): MenuItem[] => [
    { label: '打开', onClick: () => open(p) },
    {
      label: '重命名…',
      onClick: async () => {
        const n = await dialog.ask({ title: '重命名项目', input: p.name, okText: '保存' });
        if (n && n.trim() !== p.name) await api.rename(p.id, n).then(load, toast.error);
      },
    },
    { label: '复制', onClick: () => api.duplicate(p.id).then(load, toast.error) },
    { label: '导出项目文件…', onClick: async () => save(`${safeFileName(p.name)}.phylo`, await api.exportProject(p.id), 'application/json').catch(toast.error) },
    'sep',
    {
      label: '移到回收站',
      danger: true,
      onClick: async () => {
        if (!(await dialog.ask({ title: '移到回收站？', message: `“${p.name}”`, danger: true, okText: '移到回收站' }))) return;
        await api.remove(p.id).then(load, toast.error);
      },
    },
  ];
  const dropFile = async (f: File) => {
    try {
      const text = await readFileText(f);
      if (/phylo-studio-project/.test(text.slice(0, 200))) {
        const p = await api.importProject(text);
        go({ page: 'project', id: p.id, view: p.trees.length ? 'tree' : 'sequences' });
        return;
      }
      const p = await api.create(f.name.replace(/\.[^.]+$/, '') || '未命名项目');
      if (/^\uFEFF?\s*(\[[^\]]*\]\s*)*\(/.test(text) || /begin\s+trees/i.test(text)) {
        const r = await api.importTree(p.id, text, f.name);
        if (r.warnings.length) toast.info(r.warnings.slice(0, 3).join(' '));
      } else await api.importSeqs(p.id, text, f.name);
      go({ page: 'project', id: p.id, view: 'sequences' });
    } catch (e) {
      toast.error(e);
      load();
    }
  };
  return (
    <div
      className="start"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(e) => !(e.currentTarget as Node).contains(e.relatedTarget as Node) && setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        const f = e.dataTransfer.files?.[0];
        if (f) dropFile(f);
      }}
    >
      <header className="start-head">
        <div className="brand">
          <span className="brand-mark">
            <Icon name="logo" size={16} />
          </span>
          Phylo Studio
        </div>
        <div className="start-buttons">
          <button className="btn btn-primary" onClick={() => runCommand('newProject')}>
            <Icon name="plus" size={15} /> 新建项目
          </button>
          <button className="btn" onClick={() => runCommand('openProject')}>
            打开…
          </button>
          <button className="btn" onClick={() => runCommand('openExample')}>
            示例
          </button>
        </div>
        <span className="spacer" />
        <button className="icon-btn" title="使用说明" aria-label="使用说明" onClick={() => runCommand('help')}>
          <Icon name="help" />
        </button>
        <button className="icon-btn" title="设置" aria-label="设置" onClick={() => runCommand('settings')}>
          <Icon name="settings" />
        </button>
      </header>
      <main className="start-body">
        <div className="section-head">
          <h2>最近的项目</h2>
          {items && items.length > 0 && (
            <div className="input-icon">
              <Icon name="search" size={14} />
              <input className="input" placeholder="搜索" value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
          )}
        </div>
        {items === null ? null : items.length === 0 ? (
          <div className="empty-line">无项目</div>
        ) : (
          <div className="proj-grid">
            {shown.map((p) => (
              <div key={p.id} className="proj-card" tabIndex={0} onClick={() => open(p)} onKeyDown={(e) => e.key === 'Enter' && open(p)} onContextMenu={(e) => ctx.open(e, menuFor(p))}>
                <Thumb id={p.id} hasTree={p.nTrees > 0} updated={p.updatedAt} />
                <div className="proj-info">
                  <div className="proj-name" title={p.name}>
                    {p.name}
                  </div>
                  <div className="proj-meta">
                    {p.nSeq ? `${p.nSeq} 条序列` : '无序列'}{p.nTrees ? ` · ${p.nTrees} 棵树` : ''} · {formatTime(p.updatedAt)}
                  </div>
                </div>
                <button
                  className="icon-btn proj-more"
                  aria-label="更多操作"
                  onClick={(e) => {
                    e.stopPropagation();
                    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                    ctx.open({ clientX: r.right - 200, clientY: r.bottom + 4, preventDefault: () => {} }, menuFor(p));
                  }}
                >
                  <Icon name="more" />
                </button>
              </div>
            ))}
            {shown.length === 0 && <div className="empty-line">无匹配项目</div>}
          </div>
        )}
      </main>
      <footer className="statusbar">
        <span>{items ? `${items.length} 个项目` : ''}</span>
        <span className="spacer" />
        {info?.engines.map((e) => (
          <span key={e.name} className={e.path ? '' : 'warn'}>
            {engineLabel(e.name)} {e.path ? e.version : '未安装'}
          </span>
        ))}
      </footer>
      {dragging && (
        <div className="drop-overlay">
          <div>
            <Icon name="import" size={24} />
            <div>导入到新项目</div>
          </div>
        </div>
      )}
      {ctx.node}
      {dialog.node}
    </div>
  );
}

function Thumb({ id, hasTree, updated }: { id: string; hasTree: boolean; updated: string }) {
  const [svg, setSvg] = useState('');
  useEffect(() => {
    if (!hasTree) return;
    fetch(`/api/projects/${id}/thumb`)
      .then((r) => (r.ok ? r.text() : ''))
      .then(setSvg)
      .catch(() => {});
  }, [id, hasTree, updated]);
  return (
    <div className="proj-thumb">
      {svg ? <div className="proj-thumb-svg" dangerouslySetInnerHTML={{ __html: svg }} /> : <span className="proj-thumb-empty" />}
    </div>
  );
}

// ---------------- 设置 ----------------

function Settings({ info, onClose }: { info: Info | null; onClose: () => void }) {
  const toast = useToast();
  const [trash, setTrash] = useState<Awaited<ReturnType<typeof api.trash>> | null>(null);
  const loadTrash = () => api.trash().then(setTrash).catch(() => setTrash([]));
  useEffect(() => {
    loadTrash();
  }, []);
  return (
    <Modal title="设置" onClose={onClose} width={600} footer={<Button kind="primary" onClick={onClose}>完成</Button>}>
      <div className="form-section">
        <div className="form-section-title">分析引擎</div>
        <table className="kv">
          <tbody>
            {info?.engines.map((e) => (
              <tr key={e.name}>
                <th>{engineLabel(e.name)}</th>
                <td>{e.path ? <>{e.version} <span className="muted mono small">{e.path}</span></> : <span className="warn">未安装，将使用内置方法</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="form-section">
        <div className="form-section-title">存储</div>
        <table className="kv">
          <tbody>
            <tr>
              <th>项目文件夹</th>
              <td>
                <span className="mono small">{info?.dataDir}</span>{' '}
                {info?.desktop && (
                  <button className="link" onClick={() => api.openDataFolder()}>
                    打开
                  </button>
                )}
              </td>
            </tr>
            {info?.desktop && (
              <tr>
                <th>导出位置</th>
                <td className="mono small">{info.exportDir}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="form-section">
        <div className="form-section-title">回收站</div>
        {trash === null ? null : trash.length === 0 ? (
          <div className="muted small">回收站是空的。</div>
        ) : (
          <table className="grid-table">
            <tbody>
              {trash.slice(0, 50).map((t) => (
                <tr key={t.file}>
                  <td>{t.name}</td>
                  <td className="muted small">
                    {t.nSeq} 条序列 · {t.nTrees} 棵树
                  </td>
                  <td className="muted small">{formatTime(t.deletedAt)} 删除</td>
                  <td style={{ textAlign: 'right' }}>
                    <Button
                      small
                      onClick={async () => {
                        const r = await api.restore(t.file);
                        toast.ok(`已恢复“${t.name}”`);
                        onClose();
                        go({ page: 'project', id: r.id, view: 'sequences' });
                      }}
                    >
                      恢复
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </Modal>
  );
}

function ConnectAI({ info, onClose }: { info: Info | null; onClose: () => void }) {
  const toast = useToast();
  const config = info ? JSON.stringify({ mcpServers: { 'phylo-studio': { command: info.mcp.command, args: info.mcp.args, env: info.mcp.env } } }, null, 2) : '';
  return (
    <Modal
      title="连接 AI（MCP）"
      onClose={onClose}
      width={620}
      footer={
        <>
          <Button onClick={onClose}>关闭</Button>
          <Button
            kind="primary"
            icon="copy"
            onClick={async () => {
              await copyText(config);
              toast.ok('已复制配置');
            }}
          >
            复制配置
          </Button>
        </>
      }
    >
      <p className="dialog-msg">将以下配置添加到 AI 客户端的 MCP 设置中。</p>
      <pre className="code">{config}</pre>
    </Modal>
  );
}

function About({ info, onClose }: { info: Info | null; onClose: () => void }) {
  return (
    <Modal title="关于 Phylo Studio" onClose={onClose} width={420} footer={<Button kind="primary" onClick={onClose}>好</Button>}>
      <div className="about">
        <Icon name="logo" size={40} />
        <div className="start-title">Phylo Studio</div>
        <div className="muted">版本 {info?.version}</div>
        <p className="small muted">GPL-3.0</p>
        <table className="kv small">
          <tbody>
            {info?.engines.map((e) => (
              <tr key={e.name}>
                <th>{engineLabel(e.name)}</th>
                <td>{e.version ?? '未安装'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Modal>
  );
}

function Help({ onClose }: { onClose: () => void }) {
  const rows: [string, string][] = [
    ['mod+n', '新建项目'],
    ['mod+o', '打开项目文件'],
    ['mod+i', '导入序列'],
    ['mod+shift+a', '多序列比对'],
    ['mod+b', '建树'],
    ['mod+e', '导出图片'],
    ['mod+f', '查找物种'],
    ['mod+z', '撤销'],
    ['mod+shift+z', '重做'],
    ['mod+0', '适合窗口'],
    ['mod+=', '放大'],
    ['mod+-', '缩小'],
    ['mod+1', '序列'],
    ['mod+2', '比对'],
    ['mod+3', '树'],
    ['mod+\\', '显示/隐藏项目栏'],
  ];
  return (
    <Modal title="使用说明" onClose={onClose} width={680} footer={<Button kind="primary" onClick={onClose}>关闭</Button>}>
      <div className="help-cols">
        <div>
          <div className="form-section-title">基本流程</div>
          <ol className="help-list">
            <li>导入序列：拖入 FASTA / PHYLIP / NEXUS / MEGA 文件，或在“序列”页用登录号从 NCBI 下载。</li>
            <li>比对：MAFFT（自动 / L-INS-i / FFT-NS-2）。需要时用 trimAl 修剪不可靠的列。</li>
            <li>建树：最大似然（IQ-TREE，自动选模型 + UFBoot）或邻接法。</li>
            <li>树图：点选、右键编辑；在“注释”中导入表格（第一列物种名），按列上色、加色带和图例。</li>
            <li>结果：复制方法描述和参考文献，导出 SVG / PNG / Newick / 项目文件。</li>
          </ol>
          <div className="form-section-title">树的操作</div>
          <ul className="help-list">
            <li>单击选中，按住 {isMac ? '⌘' : 'Ctrl'} 或 Shift 点击可多选物种</li>
            <li>右键打开菜单：上色、改名、定根、折叠、翻转、加标签</li>
            <li>双击物种名直接改名；Esc 取消选择</li>
            <li>拖动平移，{isMac ? '⌘' : 'Ctrl'} + 滚轮或双指捏合缩放</li>
          </ul>
          <div className="form-section-title">常见问题</div>
          <dl className="faq">
            <dt>两棵树看起来不一样？</dt>
            <dd>同一拓扑可以有多种画法。用右上角“⋯”菜单里的“比较两棵树”查看是否真的不同。</dd>
            <dt>支持度多少算可靠？</dt>
            <dd>一般认为 UFBoot ≥ 95、标准自展 ≥ 70 是较强支持。</dd>
            <dt>数据会上传吗？</dt>
            <dd>不会。所有计算都在本机完成。</dd>
          </dl>
        </div>
        <div>
          <div className="form-section-title">快捷键</div>
          <table className="kv">
            <tbody>
              {rows.map(([k, v]) => (
                <tr key={k}>
                  <th className="kbd-cell">{shortcut(k)}</th>
                  <td>{v}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </Modal>
  );
}
