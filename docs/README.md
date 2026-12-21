<div align="center">
  <img src="../src/MarkdownReader/Assets/app-icon.png" width="96" height="96" alt="Folio Icon" />
  <h1>MarkdownReader (Folio)</h1>
  <p><strong>Living Manuscript on Mica · 面向 Windows 11 的便携式 Markdown / LaTeX / EPUB 阅读器</strong></p>
</div>

---

**MarkdownReader (Folio)** 是一款基于 **WPF-UI (Mica)** 与 **WebView2** 构建的离线桌面阅读器，专注沉浸阅读与 AI 协作场景。零外网依赖、免安装纯绿色，兼顾现代书刊级排版与毫秒级无感热同步。

## ✨ 核心特性

- **原生云母美学**：Windows 11 Mica 外框与纸面阅读画布，支持浅/深色无缝切换、跟随 Windows 系统主题色，以及侧栏流畅动效与折叠状态记忆。
- **多格式全离线阅读**：
  - **Markdown**：完整 GFM、安全 HTML、表格列宽自由拖拽、59 种语言 `Shiki` 语法高亮与可收纳代码块工具栏。
  - **LaTeX (`.tex`)**：离线流式解析章节/公式/定理/文献，内置 `KaTeX` 离线字体，支持行内与块级公式。
  - **EPUB**：基于独立插件隔离，支持 EPUB 2/3 目录、原书排版与深浅色对比度保护、跨章节脚注预览及纯内存全书检索。
- **专注阅读（Spotlight）**：柔和纸感聚光灯高亮当前段落，支持滚动跟随、点击锁定与 `↑`/`↓` 逐段步进。
- **AI 协作实时同步**：针对 `.md` / `.tex` 内置防抖监听与块级差量更新，外部保存瞬间同步正文与本地图片，锁定当前滚动位置零跳动。
- **书刊级阅读细节**：悬浮脚注与学术引用就地预览、离线 `Mermaid` 图表与矢量无损灯箱缩放、无级视幅拖拽（`620px`–`1800px`）、本机字体自由定制、悬浮大纲与阅读进度记忆。
- **纯粹绿色便携**：免安装、不写注册表、不劫持文件关联；配置、记录与缓存统一保存在同级 `./data/` 目录。

## ⌨️ 常用快捷键

| 快捷键 | 功能说明 |
| :--- | :--- |
| `Ctrl + O` | 打开文档（`.md` / `.tex` / `.epub`） |
| `Ctrl + F` | 页内查找 / EPUB 全书查找（`Enter` / `Shift + Enter` 切换结果） |
| `Ctrl + B` | 展开 / 收起左侧导航栏 |
| `F8` / `Ctrl + Shift + L` | 开启 / 退出专注阅读模式（开启后可用 `↑` / `↓` 逐段步进） |
| `Alt + ←` / `Alt + →` | EPUB 上一章 / 下一章 |
| `Esc` | 逐层关闭浮层、灯箱、面板或退出专注模式 |
| `Ctrl + Home` | 返回起始欢迎页 |

## 🛠️ 技术栈与目录结构

- **宿主与插件**：`.NET 10.0` + `WPF` + `WPF-UI 4.3` + 微内核文档插件架构（Text / EPUB 独立隔离）
- **离线排版内核**：`WebView2` + 原生 ES Modules + 本地离线打包依赖（`micromark` / `KaTeX` / `Shiki` / `Mermaid`），克隆后**无需 Node.js 即可直接编译**

```text
MarkdownReader/
├── MarkdownReader.sln
├── docs/                               # 项目说明与设计文档
└── src/MarkdownReader/
    ├── Assets/Web/                     # 离线前端（核心渲染、专注模式、LaTeX、EPUB 懒加载插件及 vendor）
    ├── Plugins/                        # C# 微内核插件（Abstractions / Text / Epub）
    ├── Services/                       # 文件监听、便携状态、系统主题色与工作区扫描
    ├── PluginComposition.cs            # 插件装配入口
    └── MainWindow.xaml(.cs)            # 云母主窗口与 WebView2 桥接
```

## 🚀 构建与运行

**环境要求**：Windows 10 (1809+) / Windows 11、[.NET 10.0 SDK](https://dotnet.microsoft.com/download/dotnet/10.0)（Windows 11 已内置 WebView2 Runtime）。

```powershell
# 开发运行（可附带文件路径或文件夹路径）
dotnet run --project .\src\MarkdownReader\MarkdownReader.csproj
dotnet run --project .\src\MarkdownReader\MarkdownReader.csproj -- .\docs\README.md

# 发布免安装自包含绿色版（目标机器无需安装 .NET Runtime）
dotnet publish .\src\MarkdownReader\MarkdownReader.csproj -c Release -r win-x64 --self-contained true -o .\publish\MarkdownReader

# 发布框架依赖轻量版（体积更小，需安装 .NET 10 Desktop Runtime）
dotnet publish .\src\MarkdownReader\MarkdownReader.csproj -c Release -r win-x64 --self-contained false -o .\publish\MarkdownReader-Light
```

## 📄 License

Released under the MIT License.
