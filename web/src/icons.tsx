import {
  Upload,
  Download,
  AlignLeft,
  Undo2,
  Redo2,
  Search,
  Plus,
  Minus,
  X,
  MoreHorizontal,
  FolderOpen,
  FileText,
  Dna,
  Grid3x3,
  History,
  Columns2,
  Trash2,
  Copy,
  Scissors,
  Settings,
  CircleHelp,
  ChevronRight,
  ChevronDown,
  Check,
  TriangleAlert,
  PanelRight,
  ArrowLeft,
  ArrowRight,
  Image,
  Plug,
  Info,
  Maximize2,
  Rows3,
  Pencil,
  type LucideIcon,
} from 'lucide-react';

/** 系统发育树图标（Lucide 没有合适的） */
function TreeGlyph({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 12h4M7 6v12M7 6h5M7 18h5M12 3.5v5M12 15.5v5M12 3.5h8M12 8.5h8M12 15.5h8M12 20.5h8" />
    </svg>
  );
}

const MAP: Record<string, LucideIcon> = {
  import: Upload,
  edit: Pencil,
  upload: Upload,
  export: Download,
  download: Download,
  align: AlignLeft,
  undo: Undo2,
  redo: Redo2,
  search: Search,
  plus: Plus,
  minus: Minus,
  close: X,
  more: MoreHorizontal,
  folder: FolderOpen,
  file: FileText,
  seq: Dna,
  grid: Grid3x3,
  text: FileText,
  history: History,
  compare: Columns2,
  trash: Trash2,
  copy: Copy,
  scissors: Scissors,
  settings: Settings,
  help: CircleHelp,
  chevron: ChevronRight,
  chevronDown: ChevronDown,
  check: Check,
  warn: TriangleAlert,
  panel: PanelRight,
  back: ArrowLeft,
  next: ArrowRight,
  image: Image,
  plug: Plug,
  ai: Plug,
  info: Info,
  fit: Maximize2,
  rows: Rows3,
};

export function Icon({ name, size = 16, className }: { name: string; size?: number; className?: string }) {
  const cls = `icon${className ? ' ' + className : ''}`;
  if (name === 'tree' || name === 'logo') return <TreeGlyph size={size} className={cls} />;
  const C = MAP[name];
  if (!C) return null;
  return <C size={size} strokeWidth={1.75} className={cls} aria-hidden />;
}
