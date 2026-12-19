import { useEffect, useMemo, useRef, useState } from 'react';
import { api, readFileText, safeFileName, setDesktopMode, type Info, type ProjectSummaryItem } from './api.ts';
import {
  Button,
  MenuList,
  Modal,
  useDialog,
  useToast,
  copyText,
  useSaver,
  useContextMenu,
  registerCommands,
  runCommand,
  hasCommand,
  useCommandsVersion,
  matchKey,
  isTyping,
  isMac,
  formatTime,
  shortcut,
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

  const nativeMenu = !!info?.desktop && isMac;

  return (
    <div className="app">
      {!nativeMenu && <MenuBar />}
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

// ---------------- 菜单栏 ----------------

function MenuBar() {
  const [open, setOpen] = useState<number | null>(null);
  useCommandsVersion();
  const c = (label: string, cmd: string, sc?: string, extra: Partial<Exclude<MenuItem, 'sep'>> = {}): MenuItem => ({ label, shortcut: sc, disabled: !hasCommand(cmd), onClick: () => runCommand(cmd), ...extra });
  const menus: { label: string; items: MenuItem[] }[] = [
    {
      label: '文件',
      items: [
        c('新建项目', 'newProject', 'mod+n'),
        c('打开项目文件…', 'openProject', 'mod+o'),
        c('打开示例项目', 'openExample'),
        'sep',
        c('导入序列…', 'import', 'mod+i'),
        c('导入树…', 'importTree'),
        'sep',
        c('导出图片…', 'exportFigure', 'mod+e'),
        c('导出树（Newick）', 'exportNewick'),
        c('导出比对（FASTA）', 'exportAlignment'),
        c('导出项目文件…', 'exportProject'),
        'sep',
        c('关闭项目', 'closeProject'),
      ],
    },
    {
      label: '编辑',
      items: [c('撤销', 'undo', 'mod+z'), c('重做', 'redo', 'mod+shift+z'), 'sep', c('查找物种', 'find', 'mod+f'), c('删除所选序列', 'deleteSelected', 'backspace'), 'sep', c('设置…', 'settings', 'mod+,')],
    },
    {
      label: '分析',
      items: [c('多序列比对…', 'align', 'mod+shift+a'), c('修剪比对…', 'trim'), 'sep', c('建树…', 'build', 'mod+b'), c('距离矩阵', 'viewDistances'), c('比较两棵树', 'viewCompare'), 'sep', c('方法描述', 'viewMethods', 'mod+4')],
    },
    {
      label: '视图',
      items: [
        c('序列', 'viewSequences', 'mod+1'),
        c('比对', 'viewAlignment', 'mod+2'),
        c('树', 'viewTree', 'mod+3'),
        c('操作记录', 'viewHistory'),
        'sep',
        c('矩形布局', 'layoutRect'),
        c('圆形布局', 'layoutCircular'),
        'sep',
        c('适合窗口', 'fit', 'mod+0'),
        c('放大', 'zoomIn', 'mod+='),
        c('缩小', 'zoomOut', 'mod+-'),
        'sep',
        c('显示/隐藏项目栏', 'toggleSidebar', 'mod+\\'),
        c('显示/隐藏属性面板', 'toggleInspector'),
      ],
    },
    { label: '帮助', items: [c('使用说明', 'help'), c('连接 AI（MCP）…', 'connectAI'), 'sep', c('关于 Phylo Studio', 'about')] },
  ];
  useEffect(() => {
    if (open === null) return;
    const close = () => setOpen(null);
    const key = (e: KeyboardEvent) => e.key === 'Escape' && close();
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', key);
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', key);
      window.removeEventListener('blur', close);
    };
  }, [open]);
  return (
    <div className="menubar" onMouseDown={(e) => e.stopPropagation()}>
      <a className="menubar-brand" href="#/" onClick={() => setOpen(null)}>
        <Icon name="logo" /> Phylo Studio
      </a>
      {menus.map((m, i) => (
        <div key={m.label} className="menubar-item-wrap">
          <button className={`menubar-item${open === i ? ' on' : ''}`} onMouseDown={() => setOpen(open === i ? null : i)} onMouseEnter={() => open !== null && setOpen(i)}>
            {m.label}
          </button>
          {open === i && (
            <div className="menubar-drop">
              <MenuList items={m.items} onClose={() => setOpen(null)} />
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

// ---------------- 开始页 ----------------

function StartPage({ info }: { info: Info | null }) {
  const [items, setItems] = useState<ProjectSummaryItem[] | null>(null);
  const [q, setQ] = useState('');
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
        if (!(await dialog.ask({ title: '移到回收站', message: `“${p.name}”将移到回收站，可以在“设置”中恢复。`, danger: true, okText: '移到回收站' }))) return;
        await api.remove(p.id).then(load, toast.error);
      },
    },
  ];
  const engines = info?.engines ?? [];
  return (
    <div className="start">
      <div className="start-main">
        <aside className="start-side">
          <div className="start-brand">
            <Icon name="logo" size={28} />
            <div>
              <div className="start-title">Phylo Studio</div>
              <div className="muted small">版本 {info?.version ?? '—'}</div>
            </div>
          </div>
          <div className="start-actions">
            <button className="start-action" onClick={() => runCommand('newProject')}>
              <Icon name="plus" /> 新建项目 <span className="kbd">{shortcut('mod+n')}</span>
            </button>
            <button className="start-action" onClick={() => runCommand('openProject')}>
              <Icon name="folder" /> 打开项目文件… <span className="kbd">{shortcut('mod+o')}</span>
            </button>
            <button className="start-action" onClick={() => runCommand('openExample')}>
              <Icon name="tree" /> 打开示例项目
            </button>
            <button className="start-action" onClick={() => runCommand('connectAI')}>
              <Icon name="ai" /> 连接 AI（MCP）
            </button>
            <button className="start-action" onClick={() => runCommand('help')}>
              <Icon name="help" /> 使用说明
            </button>
          </div>
        </aside>
        <section className="start-recent">
          <div className="start-recent-head">
            <span className="section-label">最近的项目</span>
            <div className="input-icon">
              <Icon name="search" size={14} />
              <input className="input input-small" placeholder="搜索项目" value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
          </div>
          {items === null ? null : items.length === 0 ? (
            <div className="empty-block">
              <p>还没有项目。</p>
              <div className="row gap">
                <Button kind="primary" icon="plus" onClick={() => runCommand('newProject')}>
                  新建项目
                </Button>
                <Button onClick={() => runCommand('openExample')}>打开示例项目</Button>
              </div>
            </div>
          ) : (
            <table className="grid-table project-table">
              <thead>
                <tr>
                  <th>名称</th>
                  <th className="num">序列</th>
                  <th className="num">树</th>
                  <th>修改时间</th>
                  <th style={{ width: 32 }} />
                </tr>
              </thead>
              <tbody>
                {shown.map((p) => (
                  <tr key={p.id} tabIndex={0} onDoubleClick={() => open(p)} onKeyDown={(e) => e.key === 'Enter' && open(p)} onClick={() => open(p)} onContextMenu={(e) => ctx.open(e, menuFor(p))}>
                    <td>
                      <span className="row gap">
                        <Icon name="file" />
                        <span className="ellipsis">{p.name}</span>
                      </span>
                    </td>
                    <td className="num">{p.nSeq ? `${p.nSeq}${p.type === 'protein' ? ' 蛋白' : ''}` : '—'}</td>
                    <td className="num">{p.nTrees || '—'}</td>
                    <td className="muted">{formatTime(p.updatedAt)}</td>
                    <td>
                      <button
                        className="icon-btn"
                        aria-label="更多操作"
                        onClick={(e) => {
                          e.stopPropagation();
                          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                          ctx.open({ clientX: r.left, clientY: r.bottom + 2, preventDefault: () => {} }, menuFor(p));
                        }}
                      >
                        <Icon name="more" />
                      </button>
                    </td>
                  </tr>
                ))}
                {shown.length === 0 && (
                  <tr>
                    <td colSpan={5} className="muted">
                      没有匹配“{q}”的项目
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          )}
        </section>
      </div>
      <footer className="statusbar">
        <span>项目文件夹：{info?.dataDir ?? '—'}</span>
        <span className="spacer" />
        {engines.map((e) => (
          <span key={e.name} className={e.path ? '' : 'warn'} title={e.path ?? '未安装，将使用内置方法'}>
            {e.name === 'mafft' ? 'MAFFT' : 'IQ-TREE'} {e.path ? e.version : '未安装'}
          </span>
        ))}
      </footer>
      {ctx.node}
      {dialog.node}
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
                <th>{e.name === 'mafft' ? 'MAFFT' : 'IQ-TREE'}</th>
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
      <p className="dialog-msg">
        把这段配置加入 AI 客户端的 MCP 设置（如 Claude 桌面版的 <span className="mono">claude_desktop_config.json</span>），重启客户端即可。AI 可以导入数据、比对、建树、编辑和导出树图，所有操作会实时显示在这里，并可撤销。
      </p>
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
        <p className="small">开源分子进化分析软件，以 GPL-3.0 许可发布。</p>
        <table className="kv small">
          <tbody>
            {info?.engines.map((e) => (
              <tr key={e.name}>
                <th>{e.name === 'mafft' ? 'MAFFT' : 'IQ-TREE'}</th>
                <td>{e.version ?? '未安装'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="muted small">比对由 MAFFT 完成，最大似然建树由 IQ-TREE 完成。发表时请按各软件要求引用。</p>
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
            <li>导入序列（FASTA、PHYLIP、NEXUS、MEGA），可以直接拖进窗口。</li>
            <li>分析 → 多序列比对。需要时用“修剪比对”去掉缺口过多的列。</li>
            <li>分析 → 建树。推荐最大似然法（IQ-TREE）。</li>
            <li>在树上点选分支或物种，在右侧面板或右键菜单中编辑。</li>
            <li>文件 → 导出图片；“方法描述”可直接复制到论文。</li>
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
            <dd>同一拓扑可以有多种画法。用“分析 → 比较两棵树”查看是否真的不同。</dd>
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
