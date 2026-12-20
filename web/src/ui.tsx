import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { saveFile, api } from './api.ts';
import { Icon } from './icons.tsx';

export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
export function shortcut(s: string): string {
  // 'mod+shift+z' → '⇧⌘Z' / 'Ctrl+Shift+Z'
  const parts = s.split('+');
  const key = parts.pop()!.toUpperCase();
  if (isMac) {
    const order = ['ctrl', 'alt', 'shift', 'mod'];
    const sym: Record<string, string> = { ctrl: '⌃', alt: '⌥', shift: '⇧', mod: '⌘' };
    return parts.sort((a, b) => order.indexOf(a) - order.indexOf(b)).map((p) => sym[p] ?? p).join('') + (key === 'BACKSPACE' ? '⌫' : key);
  }
  return parts.map((p) => (p === 'mod' ? 'Ctrl' : p === 'shift' ? 'Shift' : p === 'alt' ? 'Alt' : p)).concat(key === 'BACKSPACE' ? 'Del' : key).join('+');
}

// ---------- 偏好设置（保存在本机） ----------

export function usePref<T>(key: string, initial: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => {
    try {
      const raw = localStorage.getItem('phylo:' + key);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  });
  const set = useCallback(
    (x: T) => {
      setV(x);
      try {
        localStorage.setItem('phylo:' + key, JSON.stringify(x));
      } catch {
        /* 忽略 */
      }
    },
    [key],
  );
  return [v, set];
}

// ---------- 命令（菜单、快捷键、桌面版原生菜单共用） ----------

type CommandFn = () => void;
const commands = new Map<string, CommandFn>();
const listeners = new Set<() => void>();
export function registerCommands(map: Record<string, CommandFn | undefined>): () => void {
  const entries = Object.entries(map).filter((e): e is [string, CommandFn] => !!e[1]);
  for (const [k, fn] of entries) commands.set(k, fn);
  listeners.forEach((l) => l());
  return () => {
    for (const [k, fn] of entries) if (commands.get(k) === fn) commands.delete(k);
    listeners.forEach((l) => l());
  };
}
export function runCommand(id: string): boolean {
  const fn = commands.get(id);
  if (fn) {
    fn();
    return true;
  }
  return false;
}
export function useCommandsVersion(): number {
  const [v, setV] = useState(0);
  useEffect(() => {
    const l = () => setV((x) => x + 1);
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  }, []);
  return v;
}
export function hasCommand(id: string): boolean {
  return commands.has(id);
}
(window as any).__phylo = { command: runCommand };

// ---------- 提示消息 ----------

type ToastAction = { label: string; onClick: () => void };
type Toast = { id: number; kind: 'ok' | 'error' | 'info'; text: string; action?: ToastAction };
const ToastCtx = createContext<(kind: Toast['kind'], text: string, action?: ToastAction) => void>(() => {});

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  const seq = useRef(0);
  const push = useCallback((kind: Toast['kind'], text: string, action?: ToastAction) => {
    const id = ++seq.current;
    setItems((x) => [...x.slice(-3), { id, kind, text, action }]);
    setTimeout(() => setItems((x) => x.filter((t) => t.id !== id)), kind === 'error' ? 9000 : action ? 7000 : 3200);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className={`toast toast-${t.kind}`}>
            {t.kind === 'error' && <Icon name="warn" />}
            {t.kind === 'ok' && <Icon name="check" />}
            <span className="toast-text">{t.text}</span>
            {t.action && (
              <button className="toast-action" onClick={t.action.onClick}>
                {t.action.label}
              </button>
            )}
            <button className="toast-close" aria-label="关闭" onClick={() => setItems((x) => x.filter((y) => y.id !== t.id))}>
              <Icon name="close" size={12} />
            </button>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

export function useToast() {
  const push = useContext(ToastCtx);
  return {
    ok: (t: string, action?: ToastAction) => push('ok', t, action),
    info: (t: string) => push('info', t),
    error: (e: unknown) => push('error', e instanceof Error ? e.message : String(e)),
  };
}

// ---------- 按钮 ----------

export function Button(props: {
  children?: ReactNode;
  icon?: string;
  onClick?: () => unknown;
  kind?: 'primary' | 'secondary' | 'ghost' | 'danger';
  disabled?: boolean;
  title?: string;
  small?: boolean;
  className?: string;
}) {
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  return (
    <button
      type="button"
      className={`btn btn-${props.kind ?? 'secondary'}${props.small ? ' btn-small' : ''}${props.className ? ' ' + props.className : ''}`}
      disabled={props.disabled || busy}
      title={props.title}
      onClick={async () => {
        if (!props.onClick) return;
        try {
          setBusy(true);
          await props.onClick();
        } catch (e) {
          toast.error(e);
        } finally {
          setBusy(false);
        }
      }}
    >
      {props.icon && <Icon name={props.icon} />}
      {props.children}
    </button>
  );
}

// ---------- 对话框 ----------

export function Modal({ title, children, onClose, width = 440, footer }: { title: string; children: ReactNode; onClose: () => void; width?: number; footer?: ReactNode }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  }, [onClose]);
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" style={{ width }} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">
          <span>{title}</span>
          <button className="icon-btn" onClick={onClose} aria-label="关闭">
            <Icon name="close" size={14} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

type DialogOpts = { title: string; message?: string; input?: string; allowEmpty?: boolean; danger?: boolean; okText?: string; choices?: { value: string; label: string; primary?: boolean }[] };

export function useDialog() {
  const [state, setState] = useState<null | (DialogOpts & { resolve: (v: string | null) => void })>(null);
  const ask = (opts: DialogOpts) => new Promise<string | null>((resolve) => setState({ ...opts, resolve }));
  const close = (v: string | null) => {
    state?.resolve(v);
    setState(null);
  };
  const node = state ? <DialogView state={state} close={close} /> : null;
  return { ask, node };
}

function DialogView({ state, close }: { state: DialogOpts; close: (v: string | null) => void }) {
  const [v, setV] = useState(state.input ?? '');
  const ref = useRef<HTMLInputElement>(null);
  const okRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (ref.current) {
      ref.current.focus();
      ref.current.select();
    } else okRef.current?.focus();
  }, []);
  const submit = () => close(state.input !== undefined ? v : 'ok');
  return (
    <Modal
      title={state.title}
      onClose={() => close(null)}
      width={420}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={() => close(null)}>
            取消
          </button>
          {state.choices ? (
            state.choices.map((c) => (
              <button key={c.value} ref={c.primary ? okRef : undefined} type="button" className={`btn ${c.primary ? 'btn-primary' : 'btn-secondary'}`} onClick={() => close(c.value)}>
                {c.label}
              </button>
            ))
          ) : (
            <button ref={okRef} type="button" className={`btn ${state.danger ? 'btn-danger' : 'btn-primary'}`} disabled={state.input !== undefined && !state.allowEmpty && !v.trim()} onClick={submit}>
              {state.okText ?? '确定'}
            </button>
          )}
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (state.input === undefined || state.allowEmpty || v.trim()) submit();
        }}
      >
        {state.message && <p className="dialog-msg">{state.message}</p>}
        {state.input !== undefined && <input ref={ref} className="input" value={v} onChange={(e) => setV(e.target.value)} maxLength={200} />}
      </form>
    </Modal>
  );
}

// ---------- 菜单 ----------

export type MenuItem = { label: string; onClick?: () => void; shortcut?: string; disabled?: boolean; danger?: boolean; checked?: boolean; swatch?: string } | 'sep';

export function MenuList({ items, onClose }: { items: MenuItem[]; onClose: () => void }) {
  return (
    <div className="menu" role="menu" onMouseDown={(e) => e.stopPropagation()}>
      {items.map((it, i) =>
        it === 'sep' ? (
          <div key={i} className="menu-sep" />
        ) : (
          <button
            key={i}
            role="menuitem"
            className={`menu-item${it.danger ? ' danger' : ''}`}
            disabled={it.disabled}
            onClick={() => {
              onClose();
              it.onClick?.();
            }}
          >
            <span className="menu-check">{it.checked ? <Icon name="check" size={12} /> : null}</span>
            {it.swatch && <span className="menu-swatch" style={{ background: it.swatch }} />}
            <span className="menu-label">{it.label}</span>
            {it.shortcut && <span className="menu-shortcut">{shortcut(it.shortcut)}</span>}
          </button>
        ),
      )}
    </div>
  );
}

/**
 * 弹出菜单（声明式）：items 每次渲染都重新传入，所以菜单打开期间状态变化（例如后台任务结束）
 * 时，菜单项的可用 / 禁用会立即更新，不必关掉重开。
 */
export function PopupMenu({ x, y, items, onClose }: { x: number; y: number; items: MenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  useLayoutEffect(() => {
    closeRef.current = onClose;
  });
  useEffect(() => {
    const close = () => closeRef.current();
    const key = (e: KeyboardEvent) => e.key === 'Escape' && close();
    window.addEventListener('mousedown', close);
    window.addEventListener('blur', close);
    window.addEventListener('keydown', key);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('blur', close);
      window.removeEventListener('keydown', key);
      window.removeEventListener('resize', close);
    };
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    const r = el.getBoundingClientRect();
    if (r.right > window.innerWidth - 4) el.style.left = `${Math.max(4, window.innerWidth - r.width - 4)}px`;
    if (r.bottom > window.innerHeight - 4) el.style.top = `${Math.max(4, window.innerHeight - r.height - 4)}px`;
  }, [x, y, items.length]);
  return (
    <div ref={ref} className="ctx" style={{ left: x, top: y }}>
      <MenuList items={items} onClose={() => closeRef.current()} />
    </div>
  );
}

export function useContextMenu() {
  const [state, setState] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const open = (e: { clientX: number; clientY: number; preventDefault: () => void; stopPropagation?: () => void }, items: MenuItem[]) => {
    e.preventDefault();
    e.stopPropagation?.();
    setState({ x: e.clientX, y: e.clientY, items });
  };
  const node = state ? <PopupMenu x={state.x} y={state.y} items={state.items} onClose={() => setState(null)} /> : null;
  return { open, node };
}

// ---------- 可拖动的分隔条 ----------

export function Splitter({ value, onChange, min, max, side, reset }: { value: number; onChange: (v: number) => void; min: number; max: number; side: 'left' | 'right'; reset: number }) {
  return (
    <div
      className="splitter"
      role="separator"
      aria-orientation="vertical"
      title="拖动调整宽度，双击恢复"
      onMouseDown={(e) => {
        e.preventDefault();
        const start = e.clientX;
        const startV = value;
        const move = (ev: MouseEvent) => {
          const dx = ev.clientX - start;
          onChange(Math.round(Math.max(min, Math.min(max, startV + (side === 'left' ? dx : -dx)))));
        };
        const up = () => {
          window.removeEventListener('mousemove', move);
          window.removeEventListener('mouseup', up);
          document.body.classList.remove('resizing');
        };
        document.body.classList.add('resizing');
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
      }}
      onDoubleClick={() => onChange(reset)}
    />
  );
}

// ---------- 其他 ----------

export function Notice({ kind = 'info', children }: { kind?: 'info' | 'warn' | 'ok'; children: ReactNode }) {
  return (
    <div className={`notice notice-${kind}`}>
      <Icon name={kind === 'warn' ? 'warn' : kind === 'ok' ? 'check' : 'help'} size={14} />
      <div>{children}</div>
    </div>
  );
}

export function timeAgo(iso: string): string {
  const d = (Date.now() - new Date(iso).getTime()) / 1000;
  if (d < 60) return '刚刚';
  if (d < 3600) return `${Math.floor(d / 60)} 分钟前`;
  if (d < 86400) return `${Math.floor(d / 3600)} 小时前`;
  if (d < 86400 * 7) return `${Math.floor(d / 86400)} 天前`;
  return new Date(iso).toLocaleDateString();
}

export function formatTime(iso: string): string {
  const d = new Date(iso);
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
}

/** 复制富文本（text/html + text/plain）；不支持时退回纯文本 */
export async function copyRich(html: string, text: string): Promise<void> {
  try {
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/html': new Blob([html], { type: 'text/html' }),
          'text/plain': new Blob([text], { type: 'text/plain' }),
        }),
      ]);
      return;
    }
  } catch {
    /* 退回纯文本 */
  }
  await copyText(text);
}

/** 保存文件并提示结果（桌面版提供“在访达中显示”） */
export function useSaver() {
  const toast = useToast();
  return async (name: string, content: string | Blob, type?: string) => {
    const r = await saveFile(name, content, type);
    if (r.path) toast.ok(`已保存到“下载”：${r.name}`, { label: isMac ? '在访达中显示' : '打开文件夹', onClick: () => api.reveal(r.path!).catch(() => {}) });
    else toast.ok(`已下载：${r.name}`);
  };
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

/** 按键是否匹配快捷键（如 'mod+shift+z'） */
export function matchKey(e: KeyboardEvent, combo: string): boolean {
  const parts = combo.toLowerCase().split('+');
  const key = parts.pop()!;
  if (parts.includes('mod') !== (isMac ? e.metaKey : e.ctrlKey)) return false;
  if (parts.includes('shift') !== e.shiftKey) return false;
  if (parts.includes('alt') !== e.altKey) return false;
  const k = e.key.toLowerCase();
  if (key === '=') return k === '=' || k === '+';
  if (key === 'backspace') return k === 'backspace' || k === 'delete';
  return k === key || e.code.toLowerCase() === `key${key}` || e.code.toLowerCase() === `digit${key}`;
}

export function isTyping(e: Event): boolean {
  const t = e.target as HTMLElement | null;
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
}
