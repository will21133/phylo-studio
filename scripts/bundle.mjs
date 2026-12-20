// 准备桌面版资源：界面、打包后的服务端、Node 运行时、分析引擎、许可证
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, copyFileSync, chmodSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'build', 'resources');
// 注意：在哪个系统上运行，就打包哪个系统的 Node 和引擎
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'server'), { recursive: true });

console.log('→ 构建界面');
execSync('npx vite build', { cwd: root, stdio: 'inherit', shell: true });
cpSync(join(root, 'dist'), join(out, 'dist'), { recursive: true });

console.log('→ 打包服务端');
const common = { external: ['@resvg/resvg-js'], bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'warning', banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" } };
await build({ ...common, entryPoints: [join(root, 'app/main.ts')], outfile: join(out, 'server/server.mjs') });
await build({ ...common, entryPoints: [join(root, 'app/worker.ts')], outfile: join(out, 'server/worker.mjs') });
await build({ ...common, entryPoints: [join(root, 'mcp/main.ts')], outfile: join(out, 'server/mcp.mjs') });

console.log('→ 复制 PNG 渲染组件');
for (const dir of ['resvg-js', `resvg-js-${process.platform}-${process.arch}${process.platform === 'linux' ? '-gnu' : process.platform === 'win32' ? '-msvc' : ''}`]) {
  const src = join(root, 'node_modules/@resvg', dir);
  if (!existsSync(src)) throw new Error(`缺少 ${src}，请先 npm install`);
  cpSync(src, join(out, 'server/node_modules/@resvg', dir), { recursive: true });
}

console.log('→ 复制 Node 运行时');
const isWin = process.platform === 'win32';
const nodeName = isWin ? 'node.exe' : 'node';
copyFileSync(process.execPath, join(out, nodeName));
if (!isWin) chmodSync(join(out, nodeName), 0o755);

console.log('→ 复制分析引擎');
const eng = join(root, 'engines');
const haveEngines = isWin
  ? existsSync(join(eng, 'iqtree3.exe')) && existsSync(join(eng, 'mafft-win'))
  : existsSync(join(eng, 'iqtree3')) && existsSync(join(eng, 'mafft'));
if (!haveEngines) {
  console.error('缺少分析引擎，请先运行：npm run engines（Windows：npm run engines:win）');
  process.exit(1);
}
cpSync(eng, join(out, 'engines'), { recursive: true });

console.log('→ 许可证');
mkdirSync(join(out, 'licenses'), { recursive: true });
copyFileSync(join(root, 'LICENSE'), join(out, 'licenses', 'Phylo-Studio-GPL-3.0.txt'));
writeFileSync(
  join(out, 'licenses', 'THIRD-PARTY.txt'),
  [
    'Phylo Studio 随附以下第三方软件，各自遵循其许可证：',
    '',
    `- Node.js ${process.version} — MIT License — https://nodejs.org`,
    '- MAFFT — BSD License — https://mafft.cbrc.jp/alignment/software/license.txt',
    '- IQ-TREE — GNU GPL v2 — https://github.com/iqtree/iqtree3',
    '- trimAl — GNU GPL v3 — https://github.com/inab/trimal',
    '- resvg-js — MPL-2.0 — https://github.com/thx/resvg-js',
    '- React, Model Context Protocol SDK, zod — MIT License',
    '',
  ].join('\n'),
);
console.log('✓ 资源已准备好：' + out);
