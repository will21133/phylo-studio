/** 统一的线条图标（16×16，描边） */
const P: Record<string, string> = {
  logo: 'M2 8h3M5 4v8M5 4h4M5 12h4M9 2v4M9 10v4M9 2h5M9 6h5M9 10h5M9 14h5',
  import: 'M8 2v8M5 7l3 3 3-3M3 12v2h10v-2',
  export: 'M8 10V2M5 5l3-3 3 3M3 12v2h10v-2',
  align: 'M2 4h12M2 8h9M2 12h11M11 8h3',
  tree: 'M2 8h3M5 4v8M5 4h4M5 12h4M9 2v4M9 2h5M9 6h5',
  undo: 'M5 4L2 7l3 3M2 7h8a4 4 0 010 8H8',
  redo: 'M11 4l3 3-3 3M14 7H6a4 4 0 000 8h2',
  search: 'M7 12A5 5 0 107 2a5 5 0 000 10zM11 11l3.5 3.5',
  plus: 'M8 3v10M3 8h10',
  minus: 'M3 8h10',
  fit: 'M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4',
  close: 'M4 4l8 8M12 4l-8 8',
  more: 'M3.5 8h.01M8 8h.01M12.5 8h.01',
  folder: 'M2 4h4l1.5 1.5H14V13H2z',
  file: 'M4 2h5l3 3v9H4zM9 2v3h3',
  seq: 'M4 2c0 4 8 8 8 12M12 2c0 4-8 8-8 12M5.5 5h5M5.5 11h5',
  grid: 'M2 2h12v12H2zM2 6.5h12M2 10h12M6.5 2v12M10 2v12',
  text: 'M3 4h10M3 7h10M3 10h7M3 13h5',
  history: 'M8 4v4l3 2M2.5 8a5.5 5.5 0 105.5-5.5A5.5 5.5 0 003 5.5M2 2v3.5h3.5',
  compare: 'M5 2v12M11 2v12M2 5h3M2 11h3M11 8h3',
  trash: 'M3 4h10M6 4V2h4v2M4.5 4l.8 10h5.4l.8-10',
  copy: 'M5 5h8v8H5zM3 11V3h8',
  scissors: 'M5 6a2 2 0 100-4 2 2 0 000 4zM5 14a2 2 0 100-4 2 2 0 000 4zM6.5 5.5L14 12M6.5 10.5L14 4',
  settings: 'M8 10a2 2 0 100-4 2 2 0 000 4zM8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4',
  help: 'M8 15A7 7 0 108 1a7 7 0 000 14zM6 6a2 2 0 113 1.7c-.6.4-1 .8-1 1.5M8 11.5h.01',
  chevron: 'M6 4l4 4-4 4',
  chevronDown: 'M4 6l4 4 4-4',
  check: 'M3 8.5l3 3 7-7',
  warn: 'M8 2l6.5 12h-13zM8 6.5v3.5M8 12h.01',
  stop: 'M4 4h8v8H4z',
  play: 'M5 3l8 5-8 5z',
  ai: 'M8 2v2M8 12v2M2 8h2M12 8h2M5 5h6v6H5zM7 7h2v2H7z',
  sidebar: 'M2 3h12v10H2zM6 3v10',
  panel: 'M2 3h12v10H2zM10 3v10',
  dot: 'M8 8h.01',
};

export function Icon({ name, size = 16, className }: { name: keyof typeof P | string; size?: number; className?: string }) {
  const d = P[name] ?? '';
  return (
    <svg className={`icon${className ? ' ' + className : ''}`} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={d} />
    </svg>
  );
}
