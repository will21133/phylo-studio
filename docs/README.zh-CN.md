# Phylo Studio

[English](../README.md) · [下载](https://github.com/will21133/phylo-studio/releases/latest)

![最大似然树，带支持度和比例尺](images/tree.jpg)

开源的分子进化分析软件：导入序列、多序列比对、建树、编辑树图、导出论文图片和方法描述，在一个程序里完成。可以通过 MCP 让 AI 助手直接操作。

- 数据：FASTA / PHYLIP / NEXUS / MEGA 文件，或按登录号从 NCBI 下载（自动命名为“物种名 + 登录号”）
- 比对：MAFFT（自动 / L-INS-i / FFT-NS-2），trimAl 修剪（automated1 / gappyout / strict）；无引擎时使用内置方法
- 建树：IQ-TREE 最大似然（ModelFinder 自动选模型，UFBoot 或标准自展），邻接法（p / JC69 / K2P / Poisson）
- 树图：矩形与圆形布局、上色、改名、分组标签、折叠、翻转、外类群或中点定根，全部可撤销
- 注释：导入表格（第一列物种名，支持 GenBank 登录号匹配），按列给物种和同组分支上色，色带与图例自动生成
- 输出：SVG / PNG（期刊单双栏尺寸、150–600 dpi，提示印刷字号）、Newick、FASTA、距离矩阵 CSV、中英文方法描述与参考文献
- 本地运行，数据不离开本机

## 下载安装

安装包已包含 MAFFT、IQ-TREE、trimAl 和运行环境，不需要另外安装任何东西。

从[最新版本](https://github.com/will21133/phylo-studio/releases/latest)下载：

**macOS**：Apple 芯片（M1 及以后）下载 `Phylo-Studio_x.y.z_arm64.dmg`，Intel 芯片下载 `_x86_64.dmg`。打开后把 Phylo Studio 拖进“应用程序”。安装包未经 Apple 公证，第一次打开时请到“系统设置 → 隐私与安全性”点“仍要打开”。

**Windows 10 / 11（64 位）**：运行 `Phylo-Studio_x.y.z_x64-setup.exe`，安装到当前用户目录，不需要管理员权限。安装包未做代码签名，如果出现 SmartScreen 提示，点“更多信息 → 仍要运行”。系统缺少 WebView2 时安装程序会自动下载。

| | macOS | Windows |
|---|---|---|
| 项目 | `~/Documents/Phylo Studio` | `文档\Phylo Studio` |
| 导出文件 | “下载”文件夹 | “下载”文件夹 |
| 日志 | `~/Library/Logs/org.phylostudio.desktop/server.log` | `%LOCALAPPDATA%\org.phylostudio.desktop\logs\server.log` |

删除的项目进入项目文件夹下的 `trash`，可在“设置”中恢复。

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
| `fetch_ncbi` | 按登录号从 NCBI 下载序列 |
| `align` / `trim_alignment` | 多序列比对、修剪（trimAl 或按缺口比例） |
| `import_metadata` / `color_by_column` / `set_strips` | 注释表：按列上色、色带 |
| `build_tree` / `get_job` / `cancel_job` | 建树与后台任务 |
| `get_tree` / `export_newick` / `compare_trees` / `get_distance_matrix` | 读取与分析 |
| `color_clade` / `clear_color` / `rename_taxon` / `label_clade` / `collapse_clade` / `set_root` / `set_display` / `undo` | 编辑树图（按物种名指定，自动定位到所在分支） |
| `export_figure` / `get_methods` | 导出 SVG、生成方法描述 |

AI 的每一步都会实时显示在软件中，记录在“操作记录”里，并且可以撤销。

## 从源码运行

需要 Node.js 22.18 或更新版本。

```bash
npm install
npm run engines   # 下载 IQ-TREE 和 trimAl、编译 MAFFT 到 engines/
npm run app       # 构建界面并在浏览器中打开
```

打包桌面应用（需要 Rust；macOS 还需要 Xcode 命令行工具）：

```bash
npm run desktop       # macOS：生成 .app 和 .dmg
```

```powershell
npm run engines:win   # Windows：下载 IQ-TREE、MAFFT 和 trimAl 的 Windows 版
npm run desktop:win   # Windows：生成 NSIS 安装程序
```

推送到 GitHub 后，`.github/workflows/desktop.yml` 会在 Windows 上测试、打包，静默安装后做一次自检；推送 `v*` 标签时还会构建两种 Mac 安装包，并发布到 Releases。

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

GPL-3.0-or-later。随附的 MAFFT（BSD）、IQ-TREE（GPL-2）与 trimAl（GPL-3）遵循各自的许可证，发表论文时请按其要求引用。
