# Phylo Studio

开源的分子进化分析软件：导入序列、多序列比对、建树、编辑树图、导出论文图片和方法描述，在一个程序里完成。可以通过 MCP 让 AI 助手直接操作。

- 比对：MAFFT（自动 / L-INS-i / FFT-NS-2），无引擎时使用内置比对
- 建树：IQ-TREE 最大似然（ModelFinder 自动选模型，UFBoot 或标准自展），邻接法（p / JC69 / K2P / Poisson）
- 树图：矩形与圆形布局、上色、改名、分组标签、折叠、翻转、外类群或中点定根，全部可撤销
- 输出：SVG / PNG（期刊单双栏尺寸、150–600 dpi，提示印刷字号）、Newick、FASTA、距离矩阵 CSV、中英文方法描述与参考文献
- 本地运行，数据不离开本机

## 下载安装（macOS）

打开 `Phylo Studio_0.1.0_aarch64.dmg`，把 Phylo Studio 拖进“应用程序”。安装包已经包含 MAFFT、IQ-TREE 和运行环境，不需要另外安装任何东西。

当前安装包没有经过 Apple 公证。第一次打开时如果提示“无法验证开发者”，请在“应用程序”中右键点击 Phylo Studio，选择“打开”。

- 项目保存在 `~/Documents/Phylo Studio`，删除的项目进入其中的 `trash` 文件夹，可在“设置”中恢复
- 导出的文件保存到“下载”文件夹
- 运行日志：`~/Library/Logs/org.phylostudio.desktop/server.log`

## 使用

| 步骤 | 操作 |
|---|---|
| 导入 | 把 FASTA / PHYLIP / NEXUS / MEGA 文件拖进窗口；已有数据时可选择“追加”或“替换” |
| 比对 | 分析 → 多序列比对（⇧⌘A）；需要时用“修剪比对”删除缺口过多的列 |
| 建树 | 分析 → 建树（⌘B）；任务在后台运行，状态栏显示进度，可随时取消 |
| 编辑 | 点击选中，⌘/Shift 点击多选，右键打开菜单，双击物种名改名，右侧面板调整样式 |
| 导出 | 文件 → 导出图片（⌘E）；“方法描述”可直接复制到论文 |

其他功能：查找物种（⌘F，可一键选中全部结果）、两棵树并排比较并高亮差异分组、序列表格（GC 含量、缺失比例、排序）、比对中相同位点显示为点、项目文件导出与打开（发给合作者）、拖动调整面板宽度。

### 快捷键

| 快捷键 | 功能 | 快捷键 | 功能 |
|---|---|---|---|
| ⌘N | 新建项目 | ⌘Z / ⇧⌘Z | 撤销 / 重做 |
| ⌘O | 打开项目文件 | ⌘F | 查找物种 |
| ⌘I | 导入序列 | ⌘0 / ⌘= / ⌘- | 适合窗口 / 放大 / 缩小 |
| ⇧⌘A | 多序列比对 | ⌘1 / ⌘2 / ⌘3 | 序列 / 比对 / 树 |
| ⌘B | 建树 | ⌘\ | 显示/隐藏项目栏 |
| ⌘E | 导出图片 | Esc | 取消选择 |

## 连接 AI（MCP）

在软件中打开“帮助 → 连接 AI（MCP）”，复制配置，加入 AI 客户端（例如 Claude 桌面版的 `claude_desktop_config.json`）。AI 可用的工具：

| 工具 | 作用 |
|---|---|
| `list_projects` / `create_project` / `get_project` | 管理和查看项目 |
| `import_sequences` / `load_example` | 导入（替换或追加）序列 |
| `align` / `trim_alignment` | 多序列比对、修剪 |
| `build_tree` / `get_job` / `cancel_job` | 建树与后台任务 |
| `get_tree` / `export_newick` / `compare_trees` / `get_distance_matrix` | 读取与分析 |
| `color_clade` / `clear_color` / `rename_taxon` / `label_clade` / `collapse_clade` / `set_root` / `set_display` / `undo` | 编辑树图（按物种名指定，自动定位到所在分支） |
| `export_figure` / `get_methods` | 导出 SVG、生成方法描述 |

AI 的每一步都会实时显示在软件中，记录在“操作记录”里，并且可以撤销。

## 从源码运行

需要 Node.js 22.18 或更新版本。

```bash
npm install
npm run engines   # 下载 IQ-TREE、编译 MAFFT 到 engines/
npm run app       # 构建界面并在浏览器中打开
```

打包桌面应用（需要 Rust 和 Xcode 命令行工具）：

```bash
npm run desktop   # 生成 src-tauri/target/release/bundle/ 下的 .app 和 .dmg
```

开发：

```bash
npm test            # 全部测试（含真实调用 MAFFT / IQ-TREE 的集成测试）
npm run typecheck
```

### 代码结构

```
core/       算法：文件解析、距离与 NJ、比对、修剪、Newick、定根、树比较、渲染、样式命令、方法描述
app/        本地服务：项目存储（原子写入 + 跨进程锁）、后台任务、引擎调用、HTTP 接口
mcp/        MCP 服务（与界面共用同一套业务逻辑）
web/        界面（React）
src-tauri/  桌面外壳（Rust / Tauri）：启动服务、窗口、原生菜单
scripts/    引擎安装、图标生成、桌面打包
tests/      测试
```

## 许可证

GPL-3.0-or-later。随附的 MAFFT（BSD）与 IQ-TREE（GPL-2）遵循各自的许可证，发表论文时请按其要求引用。
