# Phylo Studio

开源、现代、可以接 AI 的分子进化分析软件。从序列到论文里的进化树，一个软件里完成：

**导入序列 → 多序列比对 → 建树 → 编辑树图 → 导出图和方法描述**

- **算得可靠**：比对用 [MAFFT](https://mafft.cbrc.jp/alignment/software/)，最大似然建树用 [IQ-TREE](https://iqtree.github.io/)（自动选模型 + UFBoot 支持度），都是学界广泛使用的成熟工具。内置邻接法（NJ）和简易比对，没装引擎也能用。
- **改图方便**：点一下分支就能上色、加分组标签、折叠、翻转、定外类群；双击名字直接改名。所有改动都能撤销（⌘Z）。
- **样式不丢**：颜色、改名、标签绑定在“物种”上，而不是画面位置上。重新建树、换定根以后，之前的设置会自动继承。
- **所见即所得导出**：SVG（矢量，可继续在 Illustrator / Inkscape / PPT 里编辑）和高清 PNG。
- **自动写“方法”**：根据实际使用的软件、版本、参数生成中英文方法描述和参考文献。
- **接入 AI（MCP）**：Claude 等 AI 客户端可以直接帮你导入、比对、建树、改图、导出。AI 做的每一步都会实时出现在界面上，并且都能撤销。
- **数据只在本机**：服务只监听 127.0.0.1，项目保存在本地文件夹。

## 安装

需要 [Node.js](https://nodejs.org/) 22.18 或更新版本。

```bash
git clone <仓库地址> phylo-studio
cd phylo-studio
npm install
npm run engines      # 下载 IQ-TREE、编译 MAFFT（macOS / Linux；需要 make 和 C 编译器）
npm run app          # 构建界面、启动并自动打开浏览器
```

之后每次使用只需要 `npm start`，然后打开 http://127.0.0.1:5178 。

如果你已经在系统里装了 `mafft` 和 `iqtree3`（或 `iqtree2`），软件会自动找到它们，可以跳过 `npm run engines`。

项目默认保存在 `~/Documents/Phylo Studio`，可以用环境变量 `PHYLO_DATA_DIR` 修改。删除的项目会移到其中的 `trash` 文件夹，可以找回。

## 让 AI 使用 Phylo Studio（MCP）

在软件右上角“设置与 AI 连接”里可以直接复制配置。手动配置的话，把下面的内容加到 AI 客户端的 MCP 配置中（例如 Claude 桌面版的 `claude_desktop_config.json`），路径换成你的实际路径：

```json
{
  "mcpServers": {
    "phylo-studio": {
      "command": "node",
      "args": ["/你的路径/phylo-studio/mcp/server.ts"]
    }
  }
}
```

AI 可以使用的工具：

| 工具 | 作用 |
|---|---|
| `list_projects` / `create_project` / `get_project` | 管理和查看项目 |
| `import_sequences` / `load_example` | 导入序列（文件路径或文本） |
| `align` | 多序列比对（MAFFT / 内置） |
| `build_tree` | 建树（IQ-TREE 最大似然 / NJ） |
| `get_job` / `cancel_job` | 查看、取消后台任务 |
| `get_tree` / `export_newick` | 读取树 |
| `color_clade` / `clear_color` / `rename_taxon` / `label_clade` / `collapse_clade` / `set_root` / `set_display` | 编辑树图（用物种名指定，自动找到最近共同祖先所在的分支） |
| `undo` | 撤销 |
| `export_figure` | 导出 SVG（不会覆盖已有文件，除非明确要求） |
| `get_methods` | 生成方法描述和参考文献 |

## 支持的格式

- 序列：FASTA、PHYLIP（顺序/交错）、NEXUS、MEGA (.meg)；DNA 和蛋白质自动识别
- 树：Newick（含支持度）、NEXUS 树文件（含 TRANSLATE 表）

## 开发

```bash
npm test             # 运行全部测试（包括真实调用 MAFFT / IQ-TREE 的集成测试）
npm run typecheck    # 类型检查
npm run dev:web      # 界面开发模式（需要同时运行 npm start）
```

代码结构：

```
core/     纯算法：文件解析、距离与 NJ、比对、Newick、定根、树图渲染、样式命令、方法描述
app/      本地服务：项目存储（原子写入 + 跨进程锁）、后台任务、MAFFT/IQ-TREE 调用、HTTP 接口
mcp/      MCP 服务（与界面共用同一套业务逻辑）
web/      界面（React）
tests/    测试
```

设计原则：

1. **不重写科学计算**。比对和最大似然建树交给经过验证的引擎，软件负责把流程串起来、让它好用、可复现。
2. **所有修改都是命令**。界面按钮、快捷键、AI 调用都走同一套样式命令，所以撤销、历史记录天然统一。
3. **AI 只能操作，不能编造**。AI 调用和按钮一样的命令，结果永远来自真实的计算引擎。

## 许可证

GPL-3.0-or-later。IQ-TREE、MAFFT 有各自的许可证，发表论文时请按它们的要求引用。
