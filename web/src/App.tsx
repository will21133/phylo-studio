import { useEffect, useState } from 'react';
import { api, type Info, type ProjectSummaryItem } from './api.ts';
import { Button, Modal, Notice, timeAgo, useDialog, useToast, copyText } from './ui.tsx';
import { ProjectView, type Step } from './ProjectView.tsx';

type Route = { page: 'home' } | { page: 'project'; id: string; step: Step };

const STEPS: Step[] = ['data', 'align', 'build', 'tree', 'export'];

function parseHash(): Route {
  const m = /^#\/p\/([a-z0-9]+)(?:\/(\w+))?/.exec(location.hash);
  if (m) return { page: 'project', id: m[1], step: (STEPS.includes(m[2] as Step) ? m[2] : 'data') as Step };
  return { page: 'home' };
}

export function go(route: Route) {
  location.hash = route.page === 'home' ? '#/' : `#/p/${route.id}/${route.step}`;
}

export function App() {
  const [route, setRoute] = useState<Route>(parseHash);
  const [info, setInfo] = useState<Info | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  useEffect(() => {
    const h = () => setRoute(parseHash());
    window.addEventListener('hashchange', h);
    api.info().then(setInfo).catch(() => {});
    return () => window.removeEventListener('hashchange', h);
  }, []);

  return (
    <div className="app">
      <header className="topbar">
        <a className="brand" href="#/">
          <span className="logo">
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden>
              <path d="M3 12h5M8 6v12M8 6h6M8 18h6M14 3v6M14 15v6M14 3h7M14 9h7M14 15h7M14 21h7" stroke="currentColor" strokeWidth="2" fill="none" />
            </svg>
          </span>
          Phylo Studio
        </a>
        <div className="topbar-right">
          <button className="btn btn-ghost btn-small" onClick={() => setShowSettings(true)}>
            设置与 AI 连接
          </button>
        </div>
      </header>
      {route.page === 'home' ? (
        <Home info={info} />
      ) : (
        <ProjectView key={route.id} id={route.id} step={route.step} info={info} onStep={(step) => go({ page: 'project', id: route.id, step })} />
      )}
      {showSettings && <Settings info={info} onClose={() => setShowSettings(false)} />}
    </div>
  );
}

function Home({ info }: { info: Info | null }) {
  const [items, setItems] = useState<ProjectSummaryItem[] | null>(null);
  const toast = useToast();
  const dialog = useDialog();
  const load = () => api.list().then(setItems).catch((e) => toast.error(e));
  useEffect(() => {
    load();
  }, []);

  const create = async (example: boolean) => {
    const name = example ? '示例项目' : await dialog.ask({ title: '新建项目', message: '给项目起个名字，以后可以改。', input: '我的进化树', okText: '创建' });
    if (!name) return;
    const p = await api.create(name);
    if (example) {
      await api.example(p.id);
      toast.ok('已载入示例数据（10 条模拟序列）');
    }
    go({ page: 'project', id: p.id, step: example ? 'align' : 'data' });
  };

  const missing = info?.engines.filter((e) => !e.path) ?? [];

  return (
    <main className="home">
      <section className="hero">
        <h1>从序列到论文里的进化树</h1>
        <p className="muted">导入序列 → 比对 → 建树 → 改图 → 导出。每一步都有推荐设置，所有改动都能撤销。</p>
        <div className="row gap">
          <Button kind="primary" onClick={() => create(false)}>
            ＋ 新建项目
          </Button>
          <Button onClick={() => create(true)}>用示例数据试一试</Button>
        </div>
        {missing.length > 0 && (
          <Notice kind="warn">
            没有找到 {missing.map((e) => (e.name === 'mafft' ? 'MAFFT' : 'IQ-TREE')).join(' 和 ')}，软件会自动改用内置方法（适合小数据）。
          </Notice>
        )}
      </section>
      <section>
        <h2 className="section-title">我的项目</h2>
        {items === null ? (
          <p className="muted">加载中…</p>
        ) : items.length === 0 ? (
          <div className="empty">还没有项目。点上面的“新建项目”开始，或者先用示例数据熟悉一下。</div>
        ) : (
          <div className="cards">
            {items.map((p) => (
              <div key={p.id} className="card project-card" onClick={() => go({ page: 'project', id: p.id, step: p.nTrees ? 'tree' : p.nSeq ? 'align' : 'data' })} tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && go({ page: 'project', id: p.id, step: 'data' })}>
                <div className="row between">
                  <strong className="ellipsis">{p.name}</strong>
                  <button
                    className="icon-btn"
                    title="删除项目"
                    aria-label="删除项目"
                    onClick={async (e) => {
                      e.stopPropagation();
                      const ok = await dialog.ask({ title: '删除项目', message: `确定删除“${p.name}”吗？项目会移到回收站文件夹，需要时可以找回。`, danger: true, okText: '删除' });
                      if (!ok) return;
                      try {
                        await api.remove(p.id);
                        toast.ok('已删除');
                        load();
                      } catch (err) {
                        toast.error(err);
                      }
                    }}
                  >
                    🗑
                  </button>
                </div>
                <div className="muted small">
                  {p.nSeq ? `${p.nSeq} 条${p.type === 'protein' ? '蛋白质' : 'DNA'}序列` : '还没有数据'} · {p.nTrees} 棵树 · {timeAgo(p.updatedAt)}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
      {dialog.node}
    </main>
  );
}

function Settings({ info, onClose }: { info: Info | null; onClose: () => void }) {
  const toast = useToast();
  const config = info
    ? JSON.stringify({ mcpServers: { 'phylo-studio': { command: info.mcp.command, args: info.mcp.args } } }, null, 2)
    : '';
  return (
    <Modal title="设置与 AI 连接" onClose={onClose} wide>
      <h3>分析引擎</h3>
      <table className="table">
        <tbody>
          {info?.engines.map((e) => (
            <tr key={e.name}>
              <td>{e.name === 'mafft' ? 'MAFFT（多序列比对）' : 'IQ-TREE（最大似然建树）'}</td>
              <td>{e.path ? <span className="ok">✓ 已就绪 {e.version}</span> : <span className="warn">未找到（将使用内置方法）</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h3>项目保存位置</h3>
      <p className="mono small">{info?.dataDir}</p>
      <h3>让 AI 直接使用 Phylo Studio（MCP）</h3>
      <p className="muted">
        把下面的配置加到 AI 客户端的 MCP 设置里（例如 Claude 桌面版的 <span className="mono">claude_desktop_config.json</span>）。连接后，AI 可以帮你导入数据、比对、建树、改图和导出；它做的每一步都会出现在这里，并且都能撤销。
      </p>
      <pre className="code">{config}</pre>
      <Button
        onClick={async () => {
          await copyText(config);
          toast.ok('已复制');
        }}
      >
        复制配置
      </Button>
      <p className="muted small" style={{ marginTop: 16 }}>
        Phylo Studio {info?.version} · 开源软件（GPL-3.0）
      </p>
    </Modal>
  );
}
