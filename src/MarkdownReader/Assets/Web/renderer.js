import {
  a as createJavaScriptRegexEngine, b as createHighlighterCore, c as createCssVariablesTheme,
  d as attention, f as fromMarkdown, g as gfm, k as katex, m as math, p as typescript, q as json,
  r as gfmFromMarkdown, s as shellscript, v as mathFromMarkdown
} from "./vendor/vendor.js";
import { parseLatexToMdast } from "./latex.js";
import { createSpotlightController } from "./spotlight.js";

const element = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const byId = id => document.getElementById(id);
const article = byId("article");
const manuscript = byId("manuscript");
const page = byId("page");
const outlineShell = byId("outline-shell");
const outlineCard = byId("outline-card");
const outlinePill = byId("outline-pill");
const outlinePillLabel = outlinePill?.querySelector("span");
const outlineTitle = byId("outline-title");
const outlineCollapse = byId("outline-collapse");
const outlineItems = byId("outline-items");
const welcome = byId("welcome");
const query = byId("query");
const findScopeEl = byId("find-scope");
const findResultsEl = byId("find-results");
const widthToast = byId("width-toast");
const panels = { find: byId("find-panel"), typography: byId("typography-panel"), theme: byId("theme-panel") };
const lightbox = byId("lightbox");
const lightboxStage = byId("lightbox-stage");
const lightboxContent = byId("lightbox-content");
const lightboxScale = byId("lightbox-scale");
const lightboxCaption = byId("lightbox-caption");
const refPopover = byId("ref-popover");
const refPopoverIndex = byId("ref-popover-index");
const refPopoverMeta = byId("ref-popover-meta");
const refPopoverBody = byId("ref-popover-body");
const refPopoverCopy = byId("ref-popover-copy");
const refPopoverJump = byId("ref-popover-jump");
const notice = byId("notice");
const matches = new Highlight();
const currentMatch = new Highlight();
CSS.highlights.set("folio-find", matches);
CSS.highlights.set("folio-current", currentMatch);

let activeDocument;
let activeRenderer = null;
let activePluginId = null;
let hasActiveSession = false;
let renderEpoch = 0;
let progressRestoreFrame = 0;
let customOutline = null;
let findConfig = { placeholder: "在本文中查找", scopes: null, activeScopeId: null, onScopeSearch: null, onSelectResult: null };
let scopeSearchAbortController = null;
let remoteFindEntries = [];
let remoteFindIndex = -1;
let remoteFindQuery = "";
let remoteFindCompletedQuery = null;
let remoteFindTotal = 0;
let blocks = [];
let headings = [];
let activeMacros = {};
let peekRegistry = new Map();
let lastFootnoteReturn = new Map();
let popoverState = { trigger: null, entry: null, showTimer: null, hideTimer: null, abortController: null, resolvedCopyText: null };
let popoverRenderToken = 0;
const loadedPlugins = new Map();
let reading = { theme: "system", font: "sans", fontSize: 17, contentWidth: 820, outlineOpen: true, autoPromoteRecent: false, rememberProgress: false, bodyFont: "", codeFont: "" };
let activeAccent;
let sidebarInset = 220;
let sidebarAnchorFrame = 0;
const reduceMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
const visibleWidth = () => Math.max(0, window.innerWidth - sidebarInset);
let findIndex = -1;
let noticeTimer;
let widthToastTimer;
let progressTimer;
let scrollFrame;
let mermaidLoader;
let mermaidTheme;
let mermaidCounter = 0;
let lightboxState = { scale: 1, x: 0, y: 0, baseWidth: 0, baseHeight: 0, node: null };
let anchorSession;
let mediaTick = "";
let scrollEpoch = 0;
let handledScrollEpoch = 0;

const articleObserver = new ResizeObserver(() => compensateAnchor());

const bridge = window.chrome.webview;
const send = (action, fields) => bridge.postMessage({ action, ...fields });
const sendPluginMessage = (pluginId, kind, payload = {}) =>
  send("plugin", { pluginId, kind, payload });
const spotlight = createSpotlightController({
  article,
  manuscript,
  rootElement: document.documentElement,
  onEnabledChange: enabled => send("spotlight", { enabled })
});
spotlight.suspend("welcome");
const numberFormat = new Intl.NumberFormat("zh-CN");
const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });
const alertInfo = {
  NOTE: ["备注", "ⓘ"], TIP: ["提示", "✦"], IMPORTANT: ["重要", "◇"], WARNING: ["警告", "⚠"], CAUTION: ["注意", "⊘"]
};

const bracketMath = {
  name: "folioBracketMath",
  tokenize(effects, ok, nok) {
    let closing;
    return start;
    function start(code) {
      effects.enter("folioBracketMath");
      effects.consume(code);
      return open;
    }
    function open(code) {
      if (code !== 40 && code !== 91) return nok(code);
      closing = code === 40 ? 41 : 93;
      effects.consume(code);
      return inside;
    }
    function inside(code) {
      if (code === null || code < -2) return nok(code);
      effects.consume(code);
      return code === 92 ? escape : inside;
    }
    function escape(code) {
      if (code === closing) {
        effects.consume(code);
        effects.exit("folioBracketMath");
        return ok;
      }
      if (code !== 92) return inside(code);
      effects.consume(code);
      return inside;
    }
  }
};
const parseOptions = {
  extensions: [gfm(), math(), { text: { 42: attention, 92: bracketMath, 95: attention } }],
  mdastExtensions: [
    gfmFromMarkdown(), mathFromMarkdown(),
    {
      enter: {
        folioBracketMath(token) {
          const source = this.sliceSerialize(token);
          this.enter({ type: source[1] === "[" ? "bracketMath" : "inlineMath", value: source.slice(2, -2).trim() }, token);
        }
      },
      exit: { folioBracketMath(token) { this.exit(token); } }
    }
  ]
};

const languageModules = new Set(
  "asciidoc bat bibtex c clojure cmake cpp csharp css csv dart diff dotenv elixir erlang fish fsharp go graphql groovy haskell hcl html http ini java javascript julia kotlin latex less log lua make markdown mdx nix perl php powershell proto python r rst ruby rust scala scss sql svelte swift system-verilog toml vb verilog vue xml yaml".split(" ")
);
const aliases = new Map(Object.entries({
  js: "javascript", mjs: "javascript", cjs: "javascript", ts: "typescript", mts: "typescript", cts: "typescript",
  sh: "shellscript", bash: "shellscript", zsh: "shellscript", shell: "shellscript",
  py: "python", rb: "ruby", rs: "rust", cs: "csharp", "c#": "csharp", "c++": "cpp", "f#": "fsharp",
  fs: "fsharp", ps1: "powershell", pwsh: "powershell", md: "markdown", yml: "yaml", tex: "latex",
  adoc: "asciidoc", cmd: "bat", clj: "clojure", erl: "erlang", ex: "elixir", gql: "graphql", hs: "haskell",
  tf: "hcl", kt: "kotlin", jl: "julia", makefile: "make", pl: "perl", protobuf: "proto",
  rest: "rst", sv: "system-verilog", systemverilog: "system-verilog", vbnet: "vb"
}));
const languageLabels = new Map(Object.entries({
  asciidoc: "AsciiDoc", bat: "Batch", bibtex: "BibTeX", c: "C", clojure: "Clojure", cmake: "CMake",
  cpp: "C++", csharp: "C#", css: "CSS", csv: "CSV", dart: "Dart", diff: "Diff", dotenv: "Dotenv",
  elixir: "Elixir", erlang: "Erlang", fish: "Fish", fsharp: "F#", go: "Go", graphql: "GraphQL",
  groovy: "Groovy", haskell: "Haskell", hcl: "HCL", html: "HTML", http: "HTTP", ini: "INI",
  java: "Java", javascript: "JavaScript", json: "JSON", julia: "Julia", kotlin: "Kotlin", latex: "LaTeX",
  less: "Less", log: "Log", lua: "Lua", make: "Makefile", markdown: "Markdown", mdx: "MDX", nix: "Nix",
  perl: "Perl", php: "PHP", powershell: "PowerShell", proto: "Protobuf", python: "Python", r: "R",
  rst: "reST", ruby: "Ruby", rust: "Rust", scala: "Scala", scss: "SCSS", shellscript: "Shell",
  sql: "SQL", svelte: "Svelte", swift: "Swift", "system-verilog": "SystemVerilog", toml: "TOML",
  typescript: "TypeScript", vb: "VB", verilog: "Verilog", vue: "Vue", xml: "XML", yaml: "YAML"
}));
const iconSvg = paths => {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "13.5");
  svg.setAttribute("height", "13.5");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.4");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
};
const embedded = new Map(Object.entries({ typescript, json, shellscript }));
const grammarLoads = new Map();
const highlighter = createHighlighterCore({
  themes: [createCssVariablesTheme()], langs: [], engine: createJavaScriptRegexEngine()
});

function loadMermaid() {
  if (window.mermaid) return Promise.resolve(window.mermaid);
  mermaidLoader ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "./vendor/mermaid.min.js";
    script.onload = () => window.mermaid ? resolve(window.mermaid) : reject(new Error("Mermaid unavailable"));
    script.onerror = () => {
      mermaidLoader = undefined;
      reject(new Error("Failed to load mermaid"));
    };
    document.head.append(script);
  });
  return mermaidLoader;
}

function configureMermaid(mermaid, dark) {
  const mode = dark ? "dark" : "light";
  if (mermaidTheme === mode) return;
  mermaidTheme = mode;
  const palette = dark ? {
    nodeBg: "#212630",
    nodeBorder: "#3d4656",
    text: "#e6ebf2",
    title: "#cbd5e1",
    muted: "#9aa6b8",
    clusterBg: "#1a1e26",
    clusterBorder: "#323a48",
    tertiaryBg: "#252b37",
    line: "#8b98ad",
    edgeBg: "#1d222b",
    edgeBorder: "#343d4d"
  } : {
    nodeBg: "#ffffff",
    nodeBorder: "#cbd5e1",
    text: "#1f2329",
    title: "#334155",
    muted: "#475569",
    clusterBg: "#f8fafc",
    clusterBorder: "#d8e0ea",
    tertiaryBg: "#f1f5f9",
    line: "#64748b",
    edgeBg: "#ffffff",
    edgeBorder: "#dce3ec"
  };

  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    look: "classic",
    fontSize: 13,
    flowchart: {
      look: "classic",
      useMaxWidth: true,
      wrappingWidth: 360,
      padding: 12,
      nodeSpacing: 40,
      rankSpacing: 52,
      diagramPadding: 16,
      subGraphTitleMargin: { top: 10, bottom: 14 }
    },
    sequence: {
      look: "classic",
      useMaxWidth: true
    },
    theme: "base",
    themeVariables: {
      darkMode: dark,
      background: "transparent",
      mainBkg: palette.nodeBg,
      primaryColor: palette.nodeBg,
      primaryTextColor: palette.text,
      primaryBorderColor: palette.nodeBorder,
      nodeBorder: palette.nodeBorder,
      secondaryColor: palette.clusterBg,
      secondaryTextColor: palette.text,
      secondaryBorderColor: palette.clusterBorder,
      clusterBkg: palette.clusterBg,
      clusterBorder: palette.clusterBorder,
      tertiaryColor: palette.tertiaryBg,
      tertiaryTextColor: palette.text,
      tertiaryBorderColor: palette.clusterBorder,
      titleColor: palette.title,
      lineColor: palette.line,
      defaultLinkColor: palette.line,
      arrowheadColor: palette.line,
      edgeLabelBackground: palette.edgeBg,
      strokeWidth: 1.25,
      dropShadow: "none",
      fontSize: "13px",
      fontFamily: '"Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", sans-serif'
    },
    themeCSS: `
      .node rect, .node polygon, .node circle, .node ellipse, .node path {
        stroke-width: 1px !important;
        filter: none !important;
      }
      .node rect { rx: 4px; ry: 4px; }
      .cluster rect {
        rx: 6px;
        ry: 6px;
        stroke-width: 1px !important;
        filter: none !important;
      }
      .cluster-label {
        font-weight: 600;
        font-size: 12.5px;
        letter-spacing: 0.01em;
      }
      .nodeLabel {
        font-size: 13px;
        line-height: 1.45;
      }
      .edgePaths path, .flowchart-link {
        stroke-width: 1.25px !important;
      }
      .edgeLabel {
        font-size: 11.5px;
        line-height: 1.35;
        color: ${palette.muted};
      }
      .edgeLabel p {
        margin: 0;
        padding: 0;
        background-color: transparent !important;
      }
      .edgeLabel .labelBkg {
        background-color: ${palette.edgeBg} !important;
        border: 1px solid ${palette.edgeBorder};
        border-radius: 4px;
        padding: 2px 7px;
        opacity: 1 !important;
      }
      .edgeLabel rect {
        fill: ${palette.edgeBg} !important;
        stroke: ${palette.edgeBorder};
        stroke-width: 1px;
        opacity: 1 !important;
        rx: 4px;
        ry: 4px;
      }
    `
  });
}

function parseMermaidSvg(svg) {
  const xmlDoc = new DOMParser().parseFromString(svg, "image/svg+xml");
  const xmlRoot = xmlDoc.documentElement;
  if (xmlRoot?.tagName.toLowerCase() === "svg" && !xmlDoc.querySelector("parsererror")) {
    if (xmlRoot.querySelector("script")) throw new Error("Unsafe SVG");
    return xmlRoot;
  }
  const htmlDoc = new DOMParser().parseFromString(svg, "text/html");
  const svgEl = htmlDoc.body?.querySelector("svg");
  if (svgEl?.namespaceURI === "http://www.w3.org/2000/svg") {
    if (svgEl.querySelector("script")) throw new Error("Unsafe SVG");
    return svgEl;
  }
  throw new Error("Invalid SVG");
}

function formatMermaidError(error) {
  const raw = String(error?.message || error || "").trim();
  const lineMatch = raw.match(/(?:Lexical|Parse|Syntax)\s+error\s+on\s+line\s+(\d+)/i)
    || raw.match(/\bline\s+(\d+)\b/i);
  if (lineMatch) {
    return {
      text: `图表语法错误（第 ${lineMatch[1]} 行），已回退显示源码`,
      detail: raw
    };
  }
  if (/No diagram type detected/i.test(raw)) {
    return {
      text: "未识别的 Mermaid 图表类型，已回退显示源码",
      detail: raw
    };
  }
  if (/Invalid SVG|Unsafe SVG/i.test(raw)) {
    return {
      text: "图表渲染输出异常，已回退显示源码",
      detail: raw
    };
  }
  return {
    text: "图表语法暂未闭合或有误，已回退显示源码",
    detail: raw
  };
}

async function renderMermaidCanvas(frame, source) {
  const canvas = frame.querySelector(".mermaid-canvas");
  const status = frame.querySelector(".mermaid-status");
  const dark = document.documentElement.dataset.theme === "dark";
  const token = String(++mermaidCounter);
  frame.dataset.mermaidToken = token;
  try {
    const mermaid = await loadMermaid();
    configureMermaid(mermaid, dark);
    const { svg } = await mermaid.render(`folio-mmd-${token}`, source);
    if (!frame.isConnected || frame.dataset.mermaidToken !== token) return;
    const parsed = parseMermaidSvg(svg);
    canvas.replaceChildren(document.importNode(parsed, true));
    frame.classList.remove("is-error");
    if (status) status.title = "";
    if (frame.dataset.manualSource !== "true") frame.classList.remove("is-source");
  } catch (error) {
    if (!frame.isConnected || frame.dataset.mermaidToken !== token) return;
    if (status) {
      const info = formatMermaidError(error);
      status.textContent = info.text;
      status.title = info.detail;
    }
    frame.classList.add("is-error", "is-source");
  }
}

function refreshMermaidDiagrams() {
  for (const frame of article.querySelectorAll(".mermaid-block")) {
    if (frame.dataset.mermaidSource) renderMermaidCanvas(frame, frame.dataset.mermaidSource);
  }
}

function createCodeToolbar(items) {
  const toolbar = element("div", "code-toolbar");
  const tray = element("div", "code-toolbar-items");
  const inner = element("div", "code-toolbar-inner");
  inner.append(...items);
  tray.append(inner);

  const dockToggle = element("button", "code-tool code-dock-toggle");
  dockToggle.type = "button";
  dockToggle.title = "贴边收起工具栏";
  dockToggle.setAttribute("aria-label", dockToggle.title);
  dockToggle.setAttribute("aria-expanded", "true");
  dockToggle.append(iconSvg(["M6.2 4.2L10 8L6.2 11.8"]));
  dockToggle.addEventListener("click", event => {
    const docked = toolbar.classList.toggle("is-docked");
    dockToggle.title = docked ? "展开工具栏" : "贴边收起工具栏";
    dockToggle.setAttribute("aria-label", dockToggle.title);
    dockToggle.setAttribute("aria-expanded", String(!docked));
    if (event.detail > 0) dockToggle.blur();
  });

  toolbar.append(tray, dockToggle);
  return { toolbar, inner };
}

function renderMermaid(source) {
  const frame = element("div", "mermaid-block");
  frame.dataset.mermaidSource = source;
  const langTag = element("span", "code-lang", "Mermaid");

  const copy = element("button", "code-tool");
  copy.type = "button";
  copy.title = "复制 Mermaid 源码";
  copy.setAttribute("aria-label", copy.title);
  const setCopyIcon = copied => {
    copy.classList.toggle("is-copied", copied);
    copy.replaceChildren(iconSvg(copied
      ? ["M3.2 8.5L6.5 11.8L12.8 4.6"]
      : ["M5.8 5.8H12.2A1.3 1.3 0 0 1 13.5 7.1V12.2A1.3 1.3 0 0 1 12.2 13.5H5.8A1.3 1.3 0 0 1 4.5 12.2V7.1A1.3 1.3 0 0 1 5.8 5.8Z",
         "M10.5 4.5V3.6A1.1 1.1 0 0 0 9.4 2.5H3.6A1.1 1.1 0 0 0 2.5 3.6V9.4A1.1 1.1 0 0 0 3.6 10.5H4.5"]));
  };
  setCopyIcon(false);
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(source);
      setCopyIcon(true);
      setTimeout(() => setCopyIcon(false), 1400);
    } catch {
      showNotice("无法访问剪贴板");
    }
  });

  const sourceToggle = element("button", "code-tool");
  sourceToggle.type = "button";
  sourceToggle.title = "切换图表 / 源码";
  sourceToggle.setAttribute("aria-label", sourceToggle.title);
  sourceToggle.setAttribute("aria-pressed", "false");
  sourceToggle.append(iconSvg(["M5.5 4.5L2.2 8L5.5 11.5", "M10.5 4.5L13.8 8L10.5 11.5", "M9 3.5L7 12.5"]));
  sourceToggle.addEventListener("click", () => {
    const showSource = frame.classList.toggle("is-source");
    frame.dataset.manualSource = String(showSource);
    sourceToggle.setAttribute("aria-pressed", String(showSource));
  });

  const zoom = element("button", "code-tool");
  zoom.type = "button";
  zoom.title = "放大查看图表";
  zoom.setAttribute("aria-label", zoom.title);
  zoom.append(iconSvg(["M3 6.2V3H6.2", "M9.8 3H13V6.2", "M13 9.8V13H9.8", "M6.2 13H3V9.8"]));
  const openDiagramLightbox = () => {
    const svg = frame.querySelector(".mermaid-canvas svg");
    if (svg) openLightbox(svg.cloneNode(true), "Mermaid 图表", true, svg);
  };
  zoom.addEventListener("click", openDiagramLightbox);

  const status = element("div", "mermaid-status", "图表语法暂未闭合，已回退显示源码");
  const canvas = element("div", "mermaid-canvas");
  canvas.addEventListener("click", openDiagramLightbox);
  const pre = element("pre", "mermaid-source");
  pre.append(element("code", "", source));

  const { toolbar } = createCodeToolbar([langTag, element("i", "code-tool-sep"), sourceToggle, copy, zoom]);
  frame.append(toolbar, status, canvas, pre);
  queueMicrotask(() => renderMermaidCanvas(frame, source));
  return frame;
}

function computeLightboxBaseSize(node, source, isDiagram) {
  const isSvg = node.tagName.toLowerCase() === "svg";
  let width = 0;
  let height = 0;
  if (isSvg) {
    const vb = source?.viewBox?.baseVal?.width > 0 ? source.viewBox.baseVal : node.viewBox?.baseVal;
    if (vb && vb.width > 0 && vb.height > 0) {
      width = vb.width;
      height = vb.height;
    } else if (source) {
      const rect = source.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        width = rect.width;
        height = rect.height;
        if (!node.getAttribute("viewBox")) node.setAttribute("viewBox", `0 0 ${width} ${height}`);
      }
    }
  } else {
    width = source?.naturalWidth || node.naturalWidth || 0;
    height = source?.naturalHeight || node.naturalHeight || 0;
    if ((!width || !height) && source) {
      const rect = source.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        width = rect.width;
        height = rect.height;
      }
    }
  }
  if (!width || !height) return { baseWidth: 0, baseHeight: 0 };
  const stageW = Math.max(240, visibleWidth() * 0.86 - 40);
  const stageH = Math.max(200, (window.innerHeight - 44) * 0.80 - 40);
  const fit = Math.min(stageW / width, stageH / height);
  let ratio = Math.min(1, fit);
  if (isDiagram) {
    const minTarget = Math.min(640, stageW);
    if (width < minTarget) ratio = Math.min(fit, 1.5, minTarget / width);
  }
  return { baseWidth: Math.max(1, width * ratio), baseHeight: Math.max(1, height * ratio) };
}

function updateLightboxTransform() {
  const { scale, x, y, baseWidth, baseHeight, node } = lightboxState;
  if (node && baseWidth > 0 && baseHeight > 0) {
    node.style.width = `${Math.max(1, Math.round(baseWidth * scale))}px`;
    node.style.height = `${Math.max(1, Math.round(baseHeight * scale))}px`;
  }
  lightboxContent.style.transform = `translate(calc(-50% + ${Math.round(x)}px), calc(-50% + ${Math.round(y)}px))`;
  lightboxScale.textContent = `${Math.round(scale * 100)}%`;
}

function resetLightboxView() {
  lightboxState.scale = 1;
  lightboxState.x = 0;
  lightboxState.y = 0;
  updateLightboxTransform();
}

function openLightbox(node, caption, isDiagram = false, source = null) {
  if (node.tagName.toLowerCase() === "svg") {
    node.removeAttribute("width");
    node.removeAttribute("height");
    node.style.maxWidth = "none";
    node.style.maxHeight = "none";
  }
  const { baseWidth, baseHeight } = computeLightboxBaseSize(node, source, isDiagram);
  lightboxState = { scale: 1, x: 0, y: 0, baseWidth, baseHeight, node };
  if (node.tagName.toLowerCase() === "img" && (!baseWidth || !baseHeight)) {
    node.addEventListener("load", () => {
      if (lightboxState.node !== node) return;
      const sized = computeLightboxBaseSize(node, node, isDiagram);
      lightboxState.baseWidth = sized.baseWidth;
      lightboxState.baseHeight = sized.baseHeight;
      updateLightboxTransform();
    }, { once: true });
  }
  lightboxCaption.textContent = caption || "";
  lightboxContent.classList.toggle("is-diagram", isDiagram);
  lightboxContent.replaceChildren(node);
  updateLightboxTransform();
  if (!lightbox.open) lightbox.showModal();
}

function renderCode(block) {
  const rawLabel = (block.lang || "").toLowerCase();
  if (rawLabel === "mermaid") return renderMermaid(block.value);

  const frame = element("div", "code-block");
  const label = (block.lang || "").toLowerCase();
  const language = aliases.get(label) ?? label;
  const langName = languageLabels.get(language) ?? (block.lang ? block.lang : "Plain");
  const lines = block.value.split("\n");
  const foldable = lines.length > 26;

  const langTag = element("span", "code-lang", langName);
  const copy = element("button", "code-tool");
  copy.type = "button";
  copy.title = "复制代码";
  copy.setAttribute("aria-label", "复制代码");
  const setCopyIcon = copied => {
    copy.classList.toggle("is-copied", copied);
    copy.replaceChildren(iconSvg(copied
      ? ["M3.2 8.5L6.5 11.8L12.8 4.6"]
      : ["M5.8 5.8H12.2A1.3 1.3 0 0 1 13.5 7.1V12.2A1.3 1.3 0 0 1 12.2 13.5H5.8A1.3 1.3 0 0 1 4.5 12.2V7.1A1.3 1.3 0 0 1 5.8 5.8Z",
         "M10.5 4.5V3.6A1.1 1.1 0 0 0 9.4 2.5H3.6A1.1 1.1 0 0 0 2.5 3.6V9.4A1.1 1.1 0 0 0 3.6 10.5H4.5"]));
  };
  setCopyIcon(false);

  const wrapToggle = element("button", "code-tool");
  wrapToggle.type = "button";
  wrapToggle.title = "切换自动换行";
  wrapToggle.setAttribute("aria-label", "切换自动换行");
  wrapToggle.setAttribute("aria-pressed", "false");
  wrapToggle.append(iconSvg(["M2.8 4.2H13.2", "M2.8 8H11A2.1 2.1 0 0 1 11 12.2H7.2", "M9 10.4L7.1 12.2L9 14", "M2.8 12.2H4.8"]));
  wrapToggle.addEventListener("click", () => {
    const wrapped = frame.classList.toggle("is-wrapped");
    wrapToggle.setAttribute("aria-pressed", String(wrapped));
  });

  const pre = element("pre");
  const code = element("code");
  code.textContent = block.value;
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(block.value);
      setCopyIcon(true);
      setTimeout(() => setCopyIcon(false), 1400);
    } catch {
      showNotice("无法访问剪贴板");
    }
  });
  const { toolbar, inner: toolbarInner } = createCodeToolbar([langTag, element("i", "code-tool-sep"), copy, wrapToggle]);
  pre.append(code);
  frame.append(toolbar, pre);

  if (foldable) {
    frame.classList.add("is-collapsed");
    const foldToggle = element("button", "code-tool");
    foldToggle.type = "button";
    const expandBar = element("button", "code-expand");
    expandBar.type = "button";
    const syncFold = collapsed => {
      frame.classList.toggle("is-collapsed", collapsed);
      foldToggle.title = collapsed ? `展开全部（共 ${lines.length} 行）` : "收起长代码";
      foldToggle.setAttribute("aria-label", foldToggle.title);
      foldToggle.setAttribute("aria-pressed", String(!collapsed));
      foldToggle.replaceChildren(iconSvg(collapsed
        ? ["M5 6.2L8 3.2L11 6.2", "M5 9.8L8 12.8L11 9.8"]
        : ["M5 3.8L8 6.8L11 3.8", "M5 12.2L8 9.2L11 12.2"]));
      expandBar.textContent = collapsed ? `展开全部代码（共 ${lines.length} 行）` : "收起代码";
    };
    syncFold(true);
    const toggleFold = () => syncFold(!frame.classList.contains("is-collapsed"));
    foldToggle.addEventListener("click", toggleFold);
    expandBar.addEventListener("click", toggleFold);
    toolbarInner.append(foldToggle);
    frame.append(expandBar);
  }

  if (language === "diff") {
    frame.classList.add("is-diff");
    code.replaceChildren(...lines.flatMap((line, index) => [...(index ? ["\n"] : []), element("span",
      `code-line ${/^(?:\+\+\+|---|@@|diff |index )/.test(line) ? "diff-context" :
        line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : ""}`, line)]));
    return frame;
  }
  if (!languageModules.has(language) && !embedded.has(language)) return frame;

  if (!grammarLoads.has(language)) {
    grammarLoads.set(language, (async () => {
      const engine = await highlighter;
      if (!engine.getLoadedLanguages().includes(language)) {
        const grammar = embedded.get(language) ?? (await import(`./vendor/langs/${language}.js`)).default;
        await engine.loadLanguage(grammar);
      }
      return engine;
    })());
  }
  grammarLoads.get(language).then(engine => {
    const { tokens } = engine.codeToTokens(block.value, { lang: language, theme: "css-variables" });
    const fragment = document.createDocumentFragment();
    for (const [index, line] of tokens.entries()) {
      if (index) fragment.append("\n");
      const row = element("span", "code-line");
      for (const token of line) {
        const part = element("span", "", token.content);
        part.style.color = token.color || "";
        if (token.fontStyle > 0) {
          if (token.fontStyle & 1) part.style.fontStyle = "italic";
          if (token.fontStyle & 2) part.style.fontWeight = "bold";
          if (token.fontStyle & 4) part.style.textDecoration = "underline";
        }
        row.append(part);
      }
      fragment.append(row);
    }
    code.replaceChildren(fragment);
    if (panels.find.open) findInPage();
  }).catch(error => { console.warn(`无法高亮 ${language}`, error); });
  return frame;
}

function stopAnchorSession() {
  articleObserver.disconnect();
  anchorSession = undefined;
}

function setManuscriptScrollTop(nextTop) {
  const previous = manuscript.scrollTop;
  if (Math.abs(previous - nextTop) < 0.5) return;
  manuscript.scrollTop = nextTop;
  if (Math.abs(manuscript.scrollTop - previous) >= 0.5) scrollEpoch++;
}

function captureViewportAnchor() {
  if (manuscript.scrollTop <= 0 || !blocks.length) return null;
  const viewportTop = manuscript.getBoundingClientRect().top;
  const index = blocks.findIndex(block => block.element.getBoundingClientRect().bottom > viewportTop);
  if (index < 0) return null;
  const element = blocks[index].element;
  return { index, element, top: element.getBoundingClientRect().top };
}

function compensateAnchor() {
  if (!anchorSession || !anchorSession.element.isConnected) {
    if (anchorSession) stopAnchorSession();
    return;
  }
  const delta = anchorSession.element.getBoundingClientRect().top - anchorSession.top;
  if (Math.abs(delta) < 0.5) return;
  setManuscriptScrollTop(manuscript.scrollTop + delta);
}

function beginAnchorSession(element, top) {
  stopAnchorSession();
  if (!element || !element.isConnected || typeof top !== "number") return;
  anchorSession = { element, top };
  articleObserver.observe(article);
  for (const img of article.querySelectorAll("img")) {
    if (!img.complete) img.addEventListener("load", compensateAnchor, { once: true });
  }
}

function normalizeMediaPath(url) {
  const parts = [];
  for (const segment of url.replace(/\\/g, "/").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === ".." && parts.length && parts[parts.length - 1] !== "..") parts.pop();
    else parts.push(segment);
  }
  return parts.join("/");
}

function refreshMedia(tick, paths) {
  if (paths !== null && !Array.isArray(paths)) return;
  const targets = paths === null ? null : new Set(paths.map(p => normalizeMediaPath(p).toLowerCase()));
  const matched = [...article.querySelectorAll("img")].filter(img =>
    img.dataset.baseSrc && (!targets || targets.has((img.dataset.mediaPath || "").toLowerCase()))
  );
  if (!matched.length) return;

  if (!anchorSession) {
    const captured = captureViewportAnchor();
    if (captured) beginAnchorSession(captured.element, captured.top);
  }
  mediaTick = String(tick);
  for (const img of matched) {
    if (anchorSession) img.addEventListener("load", compensateAnchor, { once: true });
    img.src = `${img.dataset.baseSrc}&t=${encodeURIComponent(mediaTick)}`;
  }
}

const VOID_HTML_TAGS = new Set(["br", "hr", "wbr"]);
const PAIRED_HTML_TAGS = new Set([
  "a", "abbr", "b", "bdi", "bdo", "blockquote", "center", "cite", "code", "dd", "del", "details",
  "div", "dl", "dt", "em", "figcaption", "figure", "h1", "h2", "h3", "h4", "h5", "h6", "i",
  "ins", "kbd", "li", "mark", "ol", "p", "pre", "q", "rp", "rt", "ruby", "s", "samp", "small",
  "span", "strong", "sub", "summary", "sup", "u", "ul", "var"
]);
const SAFE_HTML_TAGS = new Set([
  ...VOID_HTML_TAGS,
  ...PAIRED_HTML_TAGS,
  "caption", "col", "colgroup", "img", "table", "tbody", "td", "tfoot", "th", "thead", "tr"
]);
const SAFE_ALIGN = new Set(["left", "center", "right", "justify"]);
const htmlDomParser = new DOMParser();

function isSafeHtmlSize(value) {
  return /^\d+(?:\.\d+)?(?:px|%)?$/i.test(value.trim());
}

function buildSafeLocalImage(src, alt, title) {
  const target = element("img");
  target.alt = alt ?? "";
  if (title) target.title = title;
  if (src && !/^(?:[a-z][\w+.-]*:|[\\/])/i.test(src)) {
    let relative = src;
    try { relative = decodeURIComponent(relative); } catch (error) {
      if (!(error instanceof URIError)) throw error;
    }
    const baseSrc = `https://media.folio.local/image?${encodeURIComponent(relative)}`;
    target.dataset.baseSrc = baseSrc;
    target.dataset.mediaPath = normalizeMediaPath(relative);
    target.src = mediaTick ? `${baseSrc}&t=${encodeURIComponent(mediaTick)}` : baseSrc;
  } else if (/^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|ico);base64,/i.test(src ?? "")) {
    target.src = src;
  }
  return target;
}

function sanitizeHtmlElement(sourceEl, targetEl) {
  const tag = sourceEl.tagName.toLowerCase();
  if (sourceEl.hasAttribute("title")) targetEl.title = sourceEl.getAttribute("title");
  if (sourceEl.hasAttribute("dir")) {
    const dir = sourceEl.getAttribute("dir")?.toLowerCase();
    if (dir === "ltr" || dir === "rtl" || dir === "auto") targetEl.dir = dir;
  }
  const align = sourceEl.getAttribute("align")?.toLowerCase();
  if (align && SAFE_ALIGN.has(align)) targetEl.style.textAlign = align;
  const inlineAlign = sourceEl.getAttribute("style")?.match(/(?:^|;)\s*text-align\s*:\s*(left|center|right|justify)\s*(?:;|$)/i)?.[1]?.toLowerCase();
  if (inlineAlign && SAFE_ALIGN.has(inlineAlign)) targetEl.style.textAlign = inlineAlign;

  if (tag === "a") {
    const href = sourceEl.getAttribute("href")?.trim();
    if (href && (href.startsWith("#") || /^(https?:\/\/|mailto:)/i.test(href))) targetEl.href = href;
  } else if (tag === "details") {
    if (sourceEl.hasAttribute("open")) targetEl.open = true;
  } else if (tag === "ol") {
    const start = Number(sourceEl.getAttribute("start"));
    if (Number.isInteger(start)) targetEl.start = start;
    if (sourceEl.hasAttribute("reversed")) targetEl.reversed = true;
  } else if (tag === "td" || tag === "th") {
    const colspan = Number(sourceEl.getAttribute("colspan"));
    const rowspan = Number(sourceEl.getAttribute("rowspan"));
    if (Number.isInteger(colspan) && colspan > 1 && colspan <= 50) targetEl.colSpan = colspan;
    if (Number.isInteger(rowspan) && rowspan > 1 && rowspan <= 50) targetEl.rowSpan = rowspan;
    const scope = sourceEl.getAttribute("scope")?.toLowerCase();
    if (tag === "th" && (scope === "col" || scope === "row" || scope === "colgroup" || scope === "rowgroup")) targetEl.scope = scope;
  } else if (tag === "col" || tag === "colgroup") {
    const span = Number(sourceEl.getAttribute("span"));
    if (Number.isInteger(span) && span > 1 && span <= 50) targetEl.span = span;
  }
  return targetEl;
}

function createSafeHtmlContainer(tag, rawOpenHtml) {
  const el = element(tag === "center" ? "div" : tag);
  if (tag === "center") el.style.textAlign = "center";
  if (!rawOpenHtml) return el;
  const doc = htmlDomParser.parseFromString(`${rawOpenHtml}</${tag}>`, "text/html");
  const parsed = doc.body.firstElementChild;
  if (parsed && parsed.tagName.toLowerCase() === tag) sanitizeHtmlElement(parsed, el);
  return el;
}

function sanitizeDomNode(domNode) {
  if (domNode.nodeType === Node.TEXT_NODE) return document.createTextNode(domNode.nodeValue);
  if (domNode.nodeType === Node.COMMENT_NODE) return document.createDocumentFragment();
  if (domNode.nodeType !== Node.ELEMENT_NODE) return document.createDocumentFragment();

  const tag = domNode.tagName.toLowerCase();
  if (!SAFE_HTML_TAGS.has(tag)) return null;

  if (tag === "img") {
    const img = buildSafeLocalImage(domNode.getAttribute("src"), domNode.getAttribute("alt"), domNode.getAttribute("title"));
    const width = domNode.getAttribute("width");
    const height = domNode.getAttribute("height");
    if (width && isSafeHtmlSize(width)) img.style.width = /^\d+(?:\.\d+)?$/.test(width.trim()) ? `${width.trim()}px` : width.trim();
    if (height && isSafeHtmlSize(height)) img.style.height = /^\d+(?:\.\d+)?$/.test(height.trim()) ? `${height.trim()}px` : height.trim();
    return img;
  }

  const target = element(tag === "center" ? "div" : tag);
  if (tag === "center") target.style.textAlign = "center";
  sanitizeHtmlElement(domNode, target);
  if (VOID_HTML_TAGS.has(tag)) return target;

  for (const child of domNode.childNodes) {
    const clean = sanitizeDomNode(child);
    if (!clean) return null;
    target.append(clean);
  }
  if (tag === "table") {
    const wrapper = element("div", "table-scroll");
    wrapper.append(target);
    enhanceTable(wrapper, target);
    return wrapper;
  }
  return target;
}

function renderHtmlValue(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return document.createTextNode(raw);
  if (/^(?:<!--[\s\S]*?-->\s*)+$/.test(trimmed)) return document.createDocumentFragment();

  const voidMatch = trimmed.match(/^<(br|hr|wbr)(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?\s*\/?>$/i);
  if (voidMatch) return element(voidMatch[1].toLowerCase());

  if (classifyHtmlToken(trimmed)?.kind === "open") return document.createTextNode(raw);

  if (!/^<[a-z]/i.test(trimmed)) return document.createTextNode(raw);
  const leadTag = trimmed.match(/^<([a-z][a-z0-9-]*)(?=[\s/>])/i)?.[1]?.toLowerCase();
  if (!leadTag || !SAFE_HTML_TAGS.has(leadTag)) return document.createTextNode(raw);

  const doc = htmlDomParser.parseFromString(raw, "text/html");
  if (doc.body.childNodes.length === 0) return document.createTextNode(raw);
  const fragment = document.createDocumentFragment();
  for (const child of doc.body.childNodes) {
    const clean = sanitizeDomNode(child);
    if (!clean) return document.createTextNode(raw);
    fragment.append(clean);
  }
  return fragment;
}

function classifyHtmlToken(raw) {
  const trimmed = raw.trim();
  const closeMatch = trimmed.match(/^<\/([a-z][a-z0-9-]*)\s*>$/i);
  if (closeMatch) {
    const tag = closeMatch[1].toLowerCase();
    return PAIRED_HTML_TAGS.has(tag) ? { kind: "close", tag } : null;
  }
  const openMatch = trimmed.match(/^<([a-z][a-z0-9-]*)(\s+(?:[^>"']|"[^"]*"|'[^']*')*)?\s*>$/i);
  if (openMatch && !/\/\s*>$/.test(trimmed)) {
    const tag = openMatch[1].toLowerCase();
    if (PAIRED_HTML_TAGS.has(tag)) return { kind: "open", tag, rawOpen: trimmed, rest: "" };
  }
  const detailsMatch = trimmed.match(/^(<details(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?>)\s*([\s\S]+)$/i);
  if (detailsMatch && !/<\/details\s*>/i.test(trimmed)) {
    return { kind: "open", tag: "details", rawOpen: detailsMatch[1], rest: detailsMatch[2] };
  }
  return null;
}

function pairHtmlNodes(children) {
  if (!Array.isArray(children) || children.length === 0) return children;
  const result = [];
  for (let i = 0; i < children.length; i++) {
    const node = children[i];
    if (node.type === "html") {
      const token = classifyHtmlToken(node.value);
      if (token?.kind === "open") {
        let depth = 1;
        let closeIndex = -1;
        for (let j = i + 1; j < children.length; j++) {
          if (children[j].type !== "html") continue;
          const nextToken = classifyHtmlToken(children[j].value);
          if (!nextToken || nextToken.tag !== token.tag) continue;
          if (nextToken.kind === "open") depth++;
          else if (nextToken.kind === "close" && --depth === 0) {
            closeIndex = j;
            break;
          }
        }
        if (closeIndex !== -1) {
          const inner = children.slice(i + 1, closeIndex);
          if (token.rest) inner.unshift({ type: "html", value: token.rest });
          result.push({
            type: "htmlElement",
            tag: token.tag,
            rawOpen: token.rawOpen,
            position: node.position,
            children: pairHtmlNodes(inner)
          });
          i = closeIndex;
          continue;
        }
      }
    }
    if (Array.isArray(node.children)) node.children = pairHtmlNodes(node.children);
    result.push(node);
  }
  return result;
}

function safeRefId(prefix, raw) {
  const encoded = Array.from(String(raw ?? ""), ch => /[a-zA-Z0-9_-]/.test(ch) ? ch : `_${ch.codePointAt(0).toString(16)}_`).join("");
  return `${prefix}-${encoded}`;
}

function attachLabels(target, node) {
  if (!node?.labels?.length || !target || target.nodeType !== Node.ELEMENT_NODE) return target;
  const labelIds = node.labels.map(k => safeRefId("label", k));
  target.dataset.refLabels = labelIds.join(" ");
  if (!target.id && !/^H[1-6]$/.test(target.tagName)) target.id = labelIds[0];
  return target;
}

function findTargetElement(rawTarget) {
  if (!rawTarget) return null;
  let decoded = rawTarget;
  try { decoded = decodeURIComponent(rawTarget); } catch {}
  const byDomId = document.getElementById(decoded) || document.getElementById(rawTarget);
  if (byDomId && article.contains(byDomId)) return byDomId;
  for (const el of article.querySelectorAll("[data-ref-labels]")) {
    const ids = el.dataset.refLabels.split(" ");
    if (ids.includes(decoded) || ids.includes(rawTarget)) return el;
  }
  return [...article.querySelectorAll("h1, h2, h3, h4, h5, h6")].find(node =>
    node.id === rawTarget || encodeURIComponent(node.id) === rawTarget || node.id === decoded
  ) ?? null;
}

function jumpToTarget(targetId) {
  const el = findTargetElement(targetId);
  if (!el) return;
  hideRefPopover(true);
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  spotlight.focusElement(el, { pin: true, scrollGraceMs: 520 });
  el.classList.remove("ref-target-flash");
  void el.offsetWidth;
  el.classList.add("ref-target-flash");
  setTimeout(() => el.classList.remove("ref-target-flash"), 1600);
}

const copyIconPaths = [
  "M5.8 5.8H12.2A1.3 1.3 0 0 1 13.5 7.1V12.2A1.3 1.3 0 0 1 12.2 13.5H5.8A1.3 1.3 0 0 1 4.5 12.2V7.1A1.3 1.3 0 0 1 5.8 5.8Z",
  "M10.5 4.5V3.6A1.1 1.1 0 0 0 9.4 2.5H3.6A1.1 1.1 0 0 0 2.5 3.6V9.4A1.1 1.1 0 0 0 3.6 10.5H4.5"
];
const copiedIconPaths = ["M3.2 8.5L6.5 11.8L12.8 4.6"];
const jumpIconPaths = ["M4.5 4.5L11.5 11.5", "M11.5 6.2V11.5H6.2"];

function setPopoverCopyIcon(copied) {
  refPopoverCopy.classList.toggle("is-copied", copied);
  refPopoverCopy.replaceChildren(iconSvg(copied ? copiedIconPaths : copyIconPaths), element("span", "", copied ? "已复制" : "复制"));
}
setPopoverCopyIcon(false);
refPopoverJump.replaceChildren(iconSvg(jumpIconPaths), element("span", "", "定位"));

function positionRefPopover(trigger) {
  const rect = trigger.getBoundingClientRect();
  const popRect = refPopover.getBoundingClientRect();
  const margin = 14;
  const gap = 10;
  const leftBound = sidebarInset + margin;
  const outlineVisible = !outlineShell.hidden && !outlineCard.hidden && visibleWidth() > 960;
  const rightBound = outlineVisible ? Math.min(window.innerWidth - margin, outlineCard.getBoundingClientRect().left - 12) : window.innerWidth - margin;

  let top = rect.top - popRect.height - gap;
  let placement = "top";
  if (top < margin) {
    top = rect.bottom + gap;
    placement = "bottom";
  }
  top = Math.max(margin, Math.min(top, window.innerHeight - popRect.height - margin));

  const triggerCenterX = rect.left + rect.width / 2;
  let left = triggerCenterX - popRect.width / 2;
  const maxLeft = Math.max(leftBound, rightBound - popRect.width);
  left = Math.max(leftBound, Math.min(left, maxLeft));

  const beakX = Math.round(Math.max(18, Math.min(popRect.width - 18, triggerCenterX - left)));
  refPopover.dataset.placement = placement;
  refPopover.style.setProperty("--beak-x", `${beakX}px`);
  refPopover.style.left = `${Math.round(left)}px`;
  refPopover.style.top = `${Math.round(top)}px`;
}

function registerPeekEntries(entries) {
  peekRegistry = entries instanceof Map ? new Map(entries) : new Map();
  if (!refPopover.hidden && popoverState.trigger) {
    const activeKey = popoverState.trigger.dataset.peek;
    if (!activeKey || !peekRegistry.has(activeKey) || !popoverState.trigger.isConnected) hideRefPopover(true);
    else showRefPopover(popoverState.trigger);
  }
}

function showRefPopover(trigger) {
  clearTimeout(popoverState.showTimer);
  clearTimeout(popoverState.hideTimer);
  const key = trigger?.dataset?.peek;
  const entry = key ? peekRegistry.get(key) : null;
  if (!entry) return;

  const token = ++popoverRenderToken;
  popoverState.abortController?.abort();
  const abortController = new AbortController();
  if (popoverState.trigger && popoverState.trigger !== trigger) {
    popoverState.trigger.classList.remove("is-active");
  }
  popoverState.trigger = trigger;
  popoverState.entry = entry;
  popoverState.abortController = abortController;
  popoverState.resolvedCopyText = null;
  trigger.classList.add("is-active");

  refPopover.dataset.kind = entry.kind || "footnote";
  refPopoverIndex.textContent = entry.index || "";
  refPopoverIndex.hidden = !entry.index;
  refPopoverMeta.textContent = entry.meta || "";
  refPopover.classList.toggle("is-wide", Boolean(entry.wide));
  refPopoverJump.hidden = !entry.targetId && !entry.onJump;
  setPopoverCopyIcon(false);

  const reveal = () => {
    refPopover.hidden = false;
    refPopover.classList.remove("is-visible");
    positionRefPopover(trigger);
    requestAnimationFrame(() => {
      if (token === popoverRenderToken && popoverState.trigger === trigger && !refPopover.hidden) {
        positionRefPopover(trigger);
        refPopover.classList.add("is-visible");
      }
    });
  };

  const applyResolved = resolved => {
    const isRich = resolved && typeof resolved === "object" && "body" in resolved && typeof resolved.nodeType !== "number";
    const bodyNode = isRich ? resolved.body : resolved;
    if (!bodyNode) {
      hideRefPopover(true);
      return;
    }
    if (isRich) {
      if (typeof resolved.meta === "string") refPopoverMeta.textContent = resolved.meta;
      if (typeof resolved.wide === "boolean") refPopover.classList.toggle("is-wide", resolved.wide);
      if (typeof resolved.copyText === "string") popoverState.resolvedCopyText = resolved.copyText;
    }
    refPopoverBody.replaceChildren(bodyNode);
    refPopoverBody.scrollTop = 0;
    positionRefPopover(trigger);
  };

  const rendered = entry.renderBody(abortController.signal);
  if (rendered && typeof rendered.then === "function") {
    refPopoverBody.replaceChildren(element("p", "ref-popover-loading", "加载中…"));
    refPopoverBody.scrollTop = 0;
    reveal();
    rendered.then(resolved => {
      if (token !== popoverRenderToken || popoverState.trigger !== trigger || refPopover.hidden || abortController.signal.aborted) return;
      applyResolved(resolved);
    }).catch(() => {
      if (token === popoverRenderToken) hideRefPopover(true);
    });
    return;
  }

  refPopoverBody.replaceChildren(rendered);
  refPopoverBody.scrollTop = 0;
  reveal();
}

function scheduleRefPopoverShow(trigger) {
  clearTimeout(popoverState.hideTimer);
  if (!refPopover.hidden && popoverState.trigger === trigger) return;
  const delay = refPopover.hidden ? 115 : 0;
  clearTimeout(popoverState.showTimer);
  popoverState.showTimer = setTimeout(() => showRefPopover(trigger), delay);
}

function hideRefPopover(immediate = false) {
  clearTimeout(popoverState.showTimer);
  clearTimeout(popoverState.hideTimer);
  const closeNow = () => {
    popoverRenderToken++;
    popoverState.abortController?.abort();
    popoverState.abortController = null;
    popoverState.resolvedCopyText = null;
    popoverState.trigger?.classList.remove("is-active");
    refPopover.classList.remove("is-visible");
    refPopover.hidden = true;
    popoverState.trigger = null;
    popoverState.entry = null;
  };
  if (immediate) {
    closeNow();
    return;
  }
  popoverState.hideTimer = setTimeout(closeNow, 190);
}

function renderNode(node, definitions) {
  const render = child => renderNode(child, definitions);
  const wrap = (tag, children = node.children) => {
    const target = element(tag);
    target.append(...children.map(render));
    return attachLabels(target, node);
  };
  switch (node.type) {
    case "text": return document.createTextNode(node.value);
    case "paragraph":
      return node.children.length === 1 && node.children[0].type === "bracketMath" ?
        render({ ...node.children[0], type: "math", labels: node.labels }) : wrap("p");
    case "heading": return wrap(`h${node.depth}`);
    case "strong": return wrap("strong");
    case "emphasis": return wrap("em");
    case "delete": return wrap("del");
    case "break": return element("br");
    case "thematicBreak": return element("hr");
    case "inlineCode": return element("code", "", node.value);
    case "code": return attachLabels(renderCode(node), node);
    case "inlineMath":
    case "bracketMath":
    case "math": {
      const block = node.type === "math";
      const target = element(block ? "div" : "span", block ? "math-display" : "math-inline");
      if (block && node.eqNumber) {
        target.classList.add("has-eq-num");
        const body = element("span", "math-body");
        katex.render(node.value, body, { displayMode: true, throwOnError: false, strict: false, trust: false, macros: { ...activeMacros } });
        target.append(body, element("span", "math-eq-num", node.eqNumber));
      } else {
        katex.render(node.value, target, { displayMode: block, throwOnError: false, strict: false, trust: false, macros: { ...activeMacros } });
      }
      return attachLabels(target, node);
    }
    case "list": {
      const list = wrap(node.ordered ? "ol" : "ul");
      if (node.ordered && node.start !== 1) list.start = node.start;
      return list;
    }
    case "listItem": {
      const item = wrap("li");
      if (node.bibKey) {
        item.id = safeRefId("bib", node.bibKey);
        item.classList.add("bib-item");
      }
      if (node.checked === null || node.checked === undefined) return item;
      item.className = "task-item";
      const checkbox = element("input");
      checkbox.type = "checkbox";
      checkbox.checked = node.checked;
      checkbox.disabled = true;
      item.prepend(checkbox);
      return item;
    }
    case "footnoteReference": {
      if (!node._peekKey) return document.createTextNode(`[^${node.label || node.identifier || ""}]`);
      const sup = element("sup", "ref-sup");
      const link = element("a", "ref-badge is-footnote", String(node._fnNumber));
      if (node._fnRefId) link.id = node._fnRefId;
      link.href = `#${node._fnTargetId}`;
      link.dataset.peek = node._peekKey;
      link.dataset.targetId = node._fnTargetId;
      link.setAttribute("aria-label", `脚注 ${node._fnNumber}`);
      sup.append(link);
      return sup;
    }
    case "citationReference": {
      if (!node._peekKey) {
        const suffix = node.note ? `, ${node.note}` : "";
        return element("code", "ref-unresolved", `[${node.keys.join(", ")}${suffix}]`);
      }
      const link = element("a", "ref-badge is-cite", node._resolvedLabel);
      link.href = `#${node._targetId}`;
      link.dataset.peek = node._peekKey;
      link.dataset.targetId = node._targetId;
      link.setAttribute("aria-label", `参考文献 ${node._resolvedLabel}`);
      return link;
    }
    case "crossReference": {
      if (!node._peekKey) {
        return element("code", "ref-unresolved", node.cmd === "eqref" ? `(${node.key})` : node.key);
      }
      const link = element("a", "ref-badge is-xref", node._resolvedLabel);
      link.href = `#${node._targetId}`;
      link.dataset.peek = node._peekKey;
      link.dataset.targetId = node._targetId;
      link.setAttribute("aria-label", `交叉引用 ${node._resolvedLabel}`);
      return link;
    }
    case "footnoteSection": {
      const section = element("section", "footnotes-section");
      section.setAttribute("aria-label", "脚注");
      section.append(element("div", "footnotes-title", "脚注"));
      const list = element("ol", "footnotes-list");
      for (const item of node.items) {
        const li = element("li", "footnote-item");
        li.id = item.targetId;
        const body = element("div", "footnote-body");
        for (const child of item.def.children) body.append(render(child));
        if (item.refIds.length > 0) {
          const back = element("a", "footnote-backref", "↩");
          back.href = `#${item.refIds[0]}`;
          back.dataset.fnBack = item.targetId;
          back.title = "返回正文引用处";
          back.setAttribute("aria-label", "返回正文引用处");
          const lastPara = body.lastElementChild?.tagName === "P" ? body.lastElementChild : null;
          if (lastPara) lastPara.append(" ", back);
          else body.append(back);
        }
        li.append(body);
        list.append(li);
      }
      section.append(list);
      return section;
    }
    case "blockquote": {
      const first = node.children[0];
      const text = first?.type === "paragraph" && first.children[0]?.type === "text" ? first.children[0].value : "";
      const marker = text.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?: *\n| *$)/i);
      if (!marker) return wrap("blockquote");
      const [title, icon] = alertInfo[marker[1].toUpperCase()];
      const alert = element("aside", `alert ${marker[1].toLowerCase()}`);
      const heading = element("div", "alert-title");
      const symbol = element("span", "", icon);
      symbol.setAttribute("aria-hidden", "true");
      heading.append(symbol, title);
      const rest = text.slice(marker[0].length);
      const children = [...(rest ? [{ type: "text", value: rest }] : []), ...first.children.slice(1)];
      alert.append(heading, ...(children.length ? [wrap("p", children)] : []), ...node.children.slice(1).map(render));
      return attachLabels(alert, node);
    }
    case "table": {
      const wrapper = element("div", "table-scroll");
      const table = element("table");
      const header = table.createTHead();
      const body = table.createTBody();
      for (const [index, row] of node.children.entries()) {
        const target = (index === 0 ? header : body).insertRow();
        for (const [column, cell] of row.children.entries()) {
          const entry = wrap(index === 0 ? "th" : "td", cell.children);
          if (index === 0) entry.scope = "col";
          if (node.align[column]) entry.style.textAlign = node.align[column];
          target.append(entry);
        }
      }
      wrapper.append(table);
      enhanceTable(wrapper, table);
      return wrapper;
    }
    case "linkReference":
    case "link": {
      const link = node.type === "linkReference" ? definitions.get(node.identifier) : node;
      const target = wrap("a");
      if (link?.title) target.title = link.title;
      if (link?.url.startsWith("#") || /^(https?:\/\/|mailto:)/i.test(link?.url ?? "")) target.href = link.url;
      return target;
    }
    case "imageReference":
    case "image": {
      const image = node.type === "imageReference" ? definitions.get(node.identifier) : node;
      const target = buildSafeLocalImage(image?.url, node.alt, image?.title);
      return target;
    }
    case "htmlElement": {
      const container = createSafeHtmlContainer(node.tag, node.rawOpen);
      container.append(...node.children.map(render));
      return container;
    }
    case "html": return renderHtmlValue(node.value);
    default: return node.children ? wrap("span") : document.createTextNode(node.value ?? "");
  }
}

function flushProgressSave() {
  clearTimeout(progressTimer);
  progressTimer = undefined;
  activeRenderer?.saveProgress?.();
}

function scheduleProgressSave() {
  if (!reading.rememberProgress || !activeRenderer?.saveProgress) return;
  clearTimeout(progressTimer);
  progressTimer = setTimeout(flushProgressSave, 500);
}

function extractBlockText(node) {
  if (!node) return "";
  if (typeof node.value === "string") return node.value;
  return Array.isArray(node.children) ? node.children.map(extractBlockText).join(" ") : "";
}

function textSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const tokensA = new Set(a.toLowerCase().split(/\s+/).filter(Boolean));
  const tokensB = new Set(b.toLowerCase().split(/\s+/).filter(Boolean));
  if (!tokensA.size || !tokensB.size) return 0;
  let shared = 0;
  for (const token of tokensA) if (tokensB.has(token)) shared++;
  return shared / Math.max(tokensA.size, tokensB.size);
}

function visualTextUnits(text) {
  let units = 0;
  for (const ch of (text || "").trim().replace(/\s+/g, " ")) {
    units += ch.charCodeAt(0) > 0x2e7f ? 2 : 1;
  }
  return units;
}

function enhanceTable(wrapper, table) {
  const headerRows = table.tHead ? Array.from(table.tHead.rows) : [];
  if (headerRows.length !== 1) return;
  const headerCells = Array.from(headerRows[0].cells);
  const colCount = headerCells.length;
  if (colCount < 2) return;

  const allRows = Array.from(table.rows);
  for (const row of allRows) {
    if (row.cells.length !== colCount) return;
    for (const cell of row.cells) {
      if (cell.colSpan > 1 || cell.rowSpan > 1) return;
    }
  }

  for (let col = 0; col < colCount; col++) {
    const headerUnits = visualTextUnits(headerCells[col].textContent);
    if (headerUnits > 0 && headerUnits <= 14) headerCells[col].classList.add("th-nowrap");
    let maxUnits = headerUnits;
    for (let r = 1; r < allRows.length; r++) {
      maxUnits = Math.max(maxUnits, visualTextUnits(allRows[r].cells[col].textContent));
      if (maxUnits > 12) break;
    }
    if (maxUnits > 0 && maxUnits <= 12) {
      for (const row of allRows) row.cells[col].classList.add("col-compact");
    }
  }

  const MIN_COL = 52;
  const MIN_NEIGHBOR = 72;

  const ensureColGroup = widths => {
    let colgroup = table.querySelector(":scope > colgroup");
    if (!colgroup || colgroup.children.length !== colCount) {
      colgroup?.remove();
      colgroup = document.createElement("colgroup");
      for (let i = 0; i < colCount; i++) colgroup.append(document.createElement("col"));
      table.prepend(colgroup);
    }
    const cols = Array.from(colgroup.children);
    const total = widths.reduce((sum, w) => sum + w, 0);
    const containerWidth = wrapper.clientWidth;
    table.classList.add("is-resized");
    if (containerWidth > 0 && total <= containerWidth + 1.5) {
      table.style.width = "100%";
      for (let i = 0; i < colCount; i++) cols[i].style.width = `${(widths[i] / total * 100).toFixed(4)}%`;
    } else {
      table.style.width = `${Math.round(total)}px`;
      for (let i = 0; i < colCount; i++) cols[i].style.width = `${Math.round(widths[i])}px`;
    }
  };

  const resetColumns = () => {
    table.querySelector(":scope > colgroup")?.remove();
    table.style.width = "";
    table.classList.remove("is-resized");
  };

  for (let i = 0; i < colCount - 1; i++) {
    const th = headerCells[i];
    const handle = element("span", "col-resize-handle");
    handle.setAttribute("aria-hidden", "true");
    handle.title = "拖动调整列宽，双击重置";

    handle.addEventListener("dblclick", event => {
      event.preventDefault();
      event.stopPropagation();
      resetColumns();
    });

    handle.addEventListener("pointerdown", event => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();

      const startX = event.clientX;
      const startWidths = headerCells.map(cell => cell.getBoundingClientRect().width);
      const startTotal = startWidths.reduce((sum, w) => sum + w, 0);
      const containerWidth = wrapper.clientWidth;
      let dragging = false;

      handle.setPointerCapture(event.pointerId);

      const onMove = moveEvent => {
        const dx = moveEvent.clientX - startX;
        if (!dragging) {
          if (Math.abs(dx) < 2) return;
          dragging = true;
          handle.classList.add("is-dragging");
          handle.style.setProperty("--resize-guide-h", `${Math.max(0, table.offsetHeight - 2)}px`);
          document.documentElement.classList.add("is-col-resizing");
        }

        const leftStart = startWidths[i];
        const rightStart = startWidths[i + 1];
        const leftWidth = Math.max(MIN_COL, leftStart + dx);
        const appliedDx = leftWidth - leftStart;
        let rightWidth = rightStart;

        if (appliedDx > 0) {
          const borrowable = Math.max(0, rightStart - Math.min(rightStart, MIN_NEIGHBOR));
          rightWidth = rightStart - Math.min(appliedDx, borrowable);
        } else if (appliedDx < 0) {
          const shrinkable = Math.max(0, startTotal - containerWidth);
          const shrink = Math.min(-appliedDx, shrinkable);
          rightWidth = rightStart + (-appliedDx - shrink);
        }

        const nextWidths = startWidths.slice();
        nextWidths[i] = leftWidth;
        nextWidths[i + 1] = rightWidth;
        ensureColGroup(nextWidths);
        handle.style.setProperty("--resize-guide-h", `${Math.max(0, table.offsetHeight - 2)}px`);
      };

      const onEnd = () => {
        handle.classList.remove("is-dragging");
        handle.style.removeProperty("--resize-guide-h");
        document.documentElement.classList.remove("is-col-resizing");
        handle.removeEventListener("pointermove", onMove);
        handle.removeEventListener("pointerup", onEnd);
        handle.removeEventListener("pointercancel", onEnd);
      };

      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", onEnd);
      handle.addEventListener("pointercancel", onEnd);
    });

    th.append(handle);
  }
}

function renderDocument(incoming, live, savedProgress) {
  live = live && activeDocument?.path === incoming.path;
  stopAnchorSession();
  activeDocument = incoming;
  welcome.hidden = true;
  manuscript.hidden = false;

  const isLatex = incoming.format === "latex";
  if (!live) {
    stopSidebarAnchor();
    hideRefPopover(true);
    lastFootnoteReturn = new Map();
  }
  let nodes;
  let bibEntries = new Map();
  let latexLabels = new Map();
  if (isLatex) {
    const parsed = parseLatexToMdast(incoming.text);
    nodes = parsed.children;
    activeMacros = parsed.macros;
    bibEntries = parsed.bibEntries ?? new Map();
    latexLabels = parsed.labels ?? new Map();
  } else {
    nodes = fromMarkdown(incoming.text, parseOptions).children;
    activeMacros = {};
  }
  const definitions = new Map();
  if (!isLatex) {
    function prepareNodes(tree) {
      for (const node of tree) {
        if (node.type === "definition" && !definitions.has(node.identifier)) definitions.set(node.identifier, node);
        if (node.type === "paragraph") {
          const source = incoming.text.slice(node.position.start.offset, node.position.end.offset);
          if (/^\\\[[ \t]*\r?\n/.test(source) && /\r?\n[ \t]*\\\]$/.test(source)) {
            node.type = "math";
            node.value = source.slice(2, -2).trim();
            delete node.children;
          }
        }
        if (node.children) prepareNodes(node.children);
      }
    }
    prepareNodes(nodes);
    nodes = pairHtmlNodes(nodes);
  }

  const footnoteDefs = new Map();
  for (const node of nodes) {
    if (node.type === "footnoteDefinition" && node.identifier) {
      const key = String(node.identifier).toLowerCase();
      if (!footnoteDefs.has(key)) footnoteDefs.set(key, node);
    }
  }
  const orderedFootnotes = [];
  const fnMetaByKey = new Map();
  const nextPeekRegistry = new Map();

  const registerFootnote = idKey => {
    if (fnMetaByKey.has(idKey)) return fnMetaByKey.get(idKey);
    const def = footnoteDefs.get(idKey);
    if (!def) return null;
    const num = orderedFootnotes.length + 1;
    const targetId = safeRefId("fn", idKey);
    const meta = { key: idKey, num, def, targetId, refIds: [] };
    fnMetaByKey.set(idKey, meta);
    orderedFootnotes.push(meta);
    return meta;
  };

  function resolveReferences(tree) {
    for (const node of tree) {
      if (node.type === "footnoteDefinition") continue;
      if (node.type === "footnoteReference" && node.identifier) {
        const idKey = String(node.identifier).toLowerCase();
        const meta = registerFootnote(idKey);
        if (meta) {
          const refId = safeRefId("fnref", `${idKey}-${meta.refIds.length + 1}`);
          meta.refIds.push(refId);
          node._fnNumber = meta.num;
          node._fnRefId = refId;
          node._fnTargetId = meta.targetId;
          node._peekKey = `fn:${idKey}`;
        }
      } else if (node.type === "citationReference" && node.keys?.length) {
        const matched = node.keys.map(k => bibEntries.get(k)).filter(Boolean);
        if (matched.length) {
          const labels = matched.map(entry => entry.label).join(", ");
          const suffix = node.note ? `, ${node.note}` : "";
          const peekKey = `cite:${node.keys.join(",")}${node.note ? `|${node.note}` : ""}`;
          node._resolvedLabel = `[${labels}${suffix}]`;
          node._peekKey = peekKey;
          node._targetId = safeRefId("bib", matched[0].key);
          if (!nextPeekRegistry.has(peekKey)) {
            const single = matched.length === 1;
            nextPeekRegistry.set(peekKey, {
              kind: "cite",
              index: single ? `[${matched[0].label}]` : "",
              meta: single ? (node.note ? `参考文献 (${node.note})` : "参考文献") : `参考文献 ${matched.length} 篇`,
              targetId: node._targetId,
              wide: false,
              renderBody: () => {
                const frag = document.createDocumentFragment();
                if (single) {
                  const p = element("p");
                  p.append(...matched[0].children.map(c => renderNode(c, definitions)));
                  frag.append(p);
                } else {
                  for (const entry of matched) {
                    const row = element("div", "ref-popover-entry");
                    const p = element("p");
                    p.append(element("span", "ref-entry-tag", `[${entry.label}]`), " ", ...entry.children.map(c => renderNode(c, definitions)));
                    row.append(p);
                    frag.append(row);
                  }
                }
                if (!single && node.note) frag.append(element("div", "ref-popover-note", node.note));
                return frag;
              },
              getCopyText: () => matched.map(entry => `[${entry.label}] ${extractBlockText({ children: entry.children }).trim()}`).join("\n")
            });
          }
        }
      } else if (node.type === "crossReference" && node.key) {
        const info = latexLabels.get(node.key);
        if (info) {
          const peekKey = `xref:${node.key}`;
          const targetId = safeRefId("label", node.key);
          node._resolvedLabel = node.cmd === "autoref" && info.autoBadge
            ? info.autoBadge
            : node.cmd === "eqref" && info.kind !== "equation" ? `(${info.badge})` : info.badge;
          node._peekKey = peekKey;
          node._targetId = targetId;
          if (!nextPeekRegistry.has(peekKey)) {
            const metaText = info.kind === "equation" ? `公式 ${info.badge}`
              : info.kind === "theorem" ? "定理"
              : info.kind === "heading" ? "章节"
              : info.kind === "table" ? "表格"
              : info.kind === "figure" ? "图表" : "引用";
            nextPeekRegistry.set(peekKey, {
              kind: "xref",
              index: "",
              meta: metaText,
              targetId,
              wide: info.kind === "equation" || info.kind === "theorem",
              renderBody: () => {
                const frag = document.createDocumentFragment();
                if (info.kind === "equation") {
                  const mathBox = element("div", "math-display");
                  katex.render(info.node.value, mathBox, { displayMode: true, throwOnError: false, strict: false, trust: false, macros: { ...activeMacros } });
                  frag.append(mathBox);
                } else if (info.kind === "heading") {
                  const titleEl = element("div", "ref-popover-heading", info.badge);
                  frag.append(titleEl);
                  const domHeading = findTargetElement(targetId);
                  const nextSibling = domHeading?.nextElementSibling;
                  if (nextSibling && !/^H[1-6]$/.test(nextSibling.tagName)) {
                    const snippet = nextSibling.textContent.trim();
                    if (snippet) frag.append(element("p", "ref-popover-snippet", snippet.length > 220 ? `${snippet.slice(0, 220)}…` : snippet));
                  }
                } else {
                  const rendered = renderNode({ ...info.node, labels: undefined }, definitions);
                  frag.append(rendered);
                }
                return frag;
              },
              getCopyText: () => info.kind === "equation" ? info.node.value : extractBlockText(info.node).trim()
            });
          }
        }
      }
      if (Array.isArray(node.children)) resolveReferences(node.children);
    }
  }
  resolveReferences(nodes);
  for (const idKey of footnoteDefs.keys()) registerFootnote(idKey);
  for (const meta of orderedFootnotes) {
    const rawName = meta.def.label && meta.def.label !== String(meta.num) ? meta.def.label : "";
    nextPeekRegistry.set(`fn:${meta.key}`, {
      kind: "footnote",
      index: String(meta.num),
      meta: rawName ? `脚注 ${rawName}` : "脚注",
      targetId: meta.targetId,
      wide: false,
      renderBody: () => {
        const frag = document.createDocumentFragment();
        for (const child of meta.def.children) frag.append(renderNode(child, definitions));
        return frag;
      },
      getCopyText: () => extractBlockText(meta.def).trim()
    });
  }
  registerPeekEntries(nextPeekRegistry);

  const flowNodes = nodes.filter(node => node.type !== "definition" && node.type !== "footnoteDefinition");
  if (orderedFootnotes.length > 0) {
    flowNodes.push({ type: "footnoteSection", items: orderedFootnotes });
  }
  const macroSignature = isLatex ? JSON.stringify(activeMacros) : "";
  const next = flowNodes.map(node => ({
    node,
    line: node.position?.start?.line,
    signature: macroSignature + JSON.stringify(node, (key, value) => {
      if (key === "position") return undefined;
      if (key === "identifier" && definitions.has(value)) {
        const definition = definitions.get(value);
        return [value, definition.url, definition.title];
      }
      return value;
    })
  }));

  const viewportTop = manuscript.getBoundingClientRect().top;
  const anchorIndex = live && manuscript.scrollTop > 0
    ? blocks.findIndex(block => block.element.getBoundingClientRect().bottom > viewportTop)
    : -1;
  const anchor = blocks[anchorIndex]?.element;
  const anchorOffset = anchor?.getBoundingClientRect().top;
  const anchorLine = blocks[anchorIndex]?.line;
  const anchorNode = blocks[anchorIndex]?.node;
  const anchorText = extractBlockText(anchorNode).trim();

  if (live) {
    let prefix = 0;
    let previousEnd = blocks.length;
    let nextEnd = next.length;
    while (prefix < Math.min(previousEnd, nextEnd) && blocks[prefix].signature === next[prefix].signature) {
      next[prefix].element = blocks[prefix].element;
      prefix++;
    }
    while (previousEnd > prefix && nextEnd > prefix && blocks[previousEnd - 1].signature === next[nextEnd - 1].signature) {
      next[--nextEnd].element = blocks[--previousEnd].element;
    }
    const remaining = new Map();
    for (const block of blocks.slice(prefix, previousEnd)) {
      if (!remaining.has(block.signature)) remaining.set(block.signature, []);
      remaining.get(block.signature).push(block.element);
    }
    for (const block of next.slice(prefix, nextEnd)) block.element = remaining.get(block.signature)?.shift();
  }

  const retained = new Set(next.map(block => block.element));
  for (const block of blocks) if (!retained.has(block.element)) block.element.remove();
  for (const [index, block] of next.entries()) {
    if (!block.element) {
      block.element = renderNode(block.node, definitions);
      if (live) {
        block.element.classList.add("live-change");
        setTimeout(() => block.element.classList.remove("live-change"), 3700);
      }
    }
    if (article.children[index] !== block.element) article.insertBefore(block.element, article.children[index] ?? null);
  }

  const minutes = Math.max(1, Math.ceil(((incoming.text.match(/\p{Script=Han}/gu) ?? []).length / 380) +
    ((incoming.text.match(/[a-z0-9]+/gi) ?? []).length / 230)));
  byId("metadata").textContent = `${dateFormat.format(new Date(incoming.updated))} · 约 ${numberFormat.format(minutes)} 分钟阅读`;
  updateOutline();
  if (!live || anchorIndex < 0) setManuscriptScrollTop(0);
  if (!live && reading.rememberProgress && typeof savedProgress === "number" && savedProgress > 0) {
    const restoreEpoch = renderEpoch;
    if (progressRestoreFrame) cancelAnimationFrame(progressRestoreFrame);
    progressRestoreFrame = requestAnimationFrame(() => {
      progressRestoreFrame = 0;
      if (restoreEpoch !== renderEpoch || !hasActiveSession) return;
      const maxScroll = manuscript.scrollHeight - manuscript.clientHeight;
      if (maxScroll > 0) {
        setManuscriptScrollTop(Math.round(maxScroll * Math.min(1, savedProgress)));
        refreshActiveHeading();
        spotlight.onScroll();
      }
    });
  }
  let restored = null;
  if (anchor && next.length > 0) {
    restored = anchor.isConnected ? anchor : null;
    if (!restored) {
      const priorAnchor = blocks.slice(0, anchorIndex).reverse().find(block => retained.has(block.element));
      const afterAnchor = blocks.slice(anchorIndex + 1).find(block => retained.has(block.element));
      const rangeStart = priorAnchor ? next.findIndex(block => block.element === priorAnchor.element) + 1 : 0;
      const rangeEnd = afterAnchor ? next.findIndex(block => block.element === afterAnchor.element) : next.length;
      if (typeof anchorLine === "number" && rangeStart < rangeEnd) {
        let bestIdx = rangeStart;
        let bestScore = -Infinity;
        for (let k = rangeStart; k < rangeEnd; k++) {
          const candidate = next[k];
          const lineDist = typeof candidate.line === "number" ? Math.abs(candidate.line - anchorLine) : 1000;
          const sameType = candidate.node.type === anchorNode?.type ? 2 : 0;
          const similarity = anchorText ? textSimilarity(anchorText, extractBlockText(candidate.node).trim()) * 10 : 0;
          const score = sameType + similarity - lineDist * 0.01;
          if (score > bestScore) {
            bestScore = score;
            bestIdx = k;
          }
        }
        restored = next[bestIdx].element;
      } else {
        const fallback = priorAnchor
          ? next.findIndex(block => block.element === priorAnchor.element) + anchorIndex - blocks.indexOf(priorAnchor)
          : anchorIndex;
        restored = next[Math.min(Math.max(0, fallback), next.length - 1)].element;
      }
    }
    setManuscriptScrollTop(manuscript.scrollTop + restored.getBoundingClientRect().top - anchorOffset);
    beginAnchorSession(restored, anchorOffset);
  }
  blocks = next;
  refreshActiveHeading();
  spotlight.unsuspend("welcome");
  spotlight.sync({ exempt: false, preferredElement: restored });
  if (panels.find.open) findInPage();
}

function setOutlineLabel(title) {
  const label = title || "大纲";
  if (outlineTitle) outlineTitle.textContent = label;
  if (outlinePillLabel) outlinePillLabel.textContent = label;
  outlinePill?.setAttribute("aria-label", `展开${label}`);
  if (outlinePill) outlinePill.title = `展开${label}`;
  outlineCollapse?.setAttribute("aria-label", `收起${label}`);
  if (outlineCollapse) outlineCollapse.title = `收起${label}`;
}

function setOutline(items, options = {}) {
  const { title = "大纲", activeId = null, onSelect = null } = options;
  headings = [];
  setOutlineLabel(title);
  const flatItems = [];
  const linksById = new Map();
  const fragment = document.createDocumentFragment();

  const walk = (list, depth) => {
    for (const item of list || []) {
      const level = typeof item.level === "number" ? item.level : depth;
      const id = String(item.id ?? flatItems.length);
      const text = item.label || item.title || item.text || "未命名章节";
      const link = element("a");
      link.append(element("span", "", text));
      link.href = item.href || `#${encodeURIComponent(id)}`;
      link.title = text;
      link.dataset.outlineId = id;
      link.style.setProperty("--level", Math.max(0, Math.min(4, level)));
      link.addEventListener("click", event => {
        event.preventDefault();
        onSelect?.(item);
        if (!onSelect && item?.id) {
          const dest = findTargetElement(String(item.id));
          if (dest) {
            dest.scrollIntoView({ block: "start" });
            spotlight.focusElement(dest, { pin: true, scrollGraceMs: 520 });
          }
        }
        if (visibleWidth() <= 920) setOutlineOpen(false);
      });
      fragment.append(link);
      flatItems.push(item);
      linksById.set(id, link);
      if (Array.isArray(item.children) && item.children.length) walk(item.children, level + 1);
    }
  };
  walk(items, 0);

  customOutline = { items: flatItems, linksById, onSelect };
  outlineItems.replaceChildren(fragment);
  if (activeId !== null && activeId !== undefined) setActiveOutlineId(activeId);
  syncOutlineLayout();
}

function setActiveOutlineId(id) {
  if (!customOutline) return;
  const target = customOutline.linksById.get(String(id));
  const previous = outlineItems.querySelector("[aria-current]");
  if (previous === target) return;
  previous?.removeAttribute("aria-current");
  if (!target) return;
  target.setAttribute("aria-current", "location");
  const linkTop = target.offsetTop;
  const linkBottom = linkTop + target.offsetHeight;
  const viewTop = outlineItems.scrollTop;
  const viewBottom = viewTop + outlineItems.clientHeight;
  if (linkTop < viewTop) outlineItems.scrollTop = linkTop;
  else if (linkBottom > viewBottom) outlineItems.scrollTop = linkBottom - outlineItems.clientHeight;
}

function clearOutline() {
  customOutline = null;
  headings = [];
  setOutlineLabel("大纲");
  outlineItems.replaceChildren();
  syncOutlineLayout();
}

function updateOutline() {
  customOutline = null;
  setOutlineLabel("大纲");
  const ids = new Set();
  headings = [];
  const links = document.createDocumentFragment();
  for (const heading of article.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
    const text = heading.textContent.trim();
    const slug = text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}\p{M}_ -]/gu, "").replace(/ +/g, "-") || "section";
    let id = slug;
    for (let occurrence = 1; ids.has(id); occurrence++) id = `${slug}-${occurrence}`;
    ids.add(id);
    heading.id = id;
    const level = Number(heading.tagName[1]);
    if (level > 4) continue;
    const link = element("a");
    link.append(element("span", "", text || "未命名标题"));
    link.href = `#${encodeURIComponent(id)}`;
    link.title = text;
    link.style.setProperty("--level", level - 1);
    links.append(link);
    headings.push({ heading, link });
  }
  outlineItems.replaceChildren(links);
  outlineShell.hidden = headings.length === 0;
  syncOutlineLayout();
  measureHeadingOffsets();
}

let headingMeasureFrame;
function measureHeadingOffsets() {
  if (!headings.length) return;
  const manuscriptTop = manuscript.getBoundingClientRect().top - manuscript.scrollTop;
  for (const entry of headings) {
    entry.top = entry.heading.getBoundingClientRect().top - manuscriptTop;
  }
}

new ResizeObserver(() => {
  if (!headings.length || headingMeasureFrame) return;
  headingMeasureFrame = requestAnimationFrame(() => {
    headingMeasureFrame = undefined;
    measureHeadingOffsets();
  });
}).observe(article);

function refreshActiveHeading() {
  if (!headings.length) return;
  const target = manuscript.scrollTop + 55;
  let low = 0;
  let high = headings.length - 1;
  let activeIndex = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if ((headings[mid].top ?? 0) <= target) {
      activeIndex = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const active = headings[activeIndex];
  const previous = outlineItems.querySelector("[aria-current]");
  if (previous === active.link) return;
  previous?.removeAttribute("aria-current");
  active.link.setAttribute("aria-current", "location");
  const linkTop = active.link.offsetTop;
  const linkBottom = linkTop + active.link.offsetHeight;
  const viewTop = outlineItems.scrollTop;
  const viewBottom = viewTop + outlineItems.clientHeight;
  if (linkTop < viewTop) outlineItems.scrollTop = linkTop;
  else if (linkBottom > viewBottom) outlineItems.scrollTop = linkBottom - outlineItems.clientHeight;
}

manuscript.addEventListener("scroll", () => {
  if (!refPopover.hidden) hideRefPopover(true);
  if (handledScrollEpoch !== scrollEpoch) {
    handledScrollEpoch = scrollEpoch;
  } else if (anchorSession) {
    stopAnchorSession();
  }
  if (scrollFrame) return;
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = undefined;
    activeRenderer?.onScroll?.();
    spotlight.onScroll();
  });
  scheduleProgressSave();
}, { passive: true });

function getActiveFindScope() {
  if (!Array.isArray(findConfig.scopes) || findConfig.scopes.length === 0) return null;
  return findConfig.scopes.find(s => s.id === findConfig.activeScopeId) || findConfig.scopes[0];
}

function isRemoteFindScope() {
  const scope = getActiveFindScope();
  return Boolean(scope && !scope.local && typeof findConfig.onScopeSearch === "function");
}

function abortRemoteFind() {
  scopeSearchAbortController?.abort();
  scopeSearchAbortController = null;
}

function clearRemoteFindResults() {
  remoteFindEntries = [];
  remoteFindIndex = -1;
  remoteFindQuery = "";
  remoteFindCompletedQuery = null;
  remoteFindTotal = 0;
  if (findResultsEl) {
    findResultsEl.removeAttribute("aria-busy");
    findResultsEl.replaceChildren();
    findResultsEl.hidden = true;
  }
  panels.find?.classList?.remove("has-results");
}

function updateFindScopeUi() {
  const scopes = findConfig.scopes;
  const activeScope = getActiveFindScope();
  const placeholder = activeScope?.placeholder || findConfig.placeholder || "在本文中查找";
  query.placeholder = placeholder;
  query.setAttribute("aria-label", placeholder);

  if (!findScopeEl) return;
  if (!Array.isArray(scopes) || scopes.length <= 1) {
    findScopeEl.replaceChildren();
    findScopeEl.hidden = true;
    return;
  }

  const frag = document.createDocumentFragment();
  for (const scope of scopes) {
    const btn = element("button", "", scope.label || scope.id);
    btn.type = "button";
    btn.dataset.findScope = scope.id;
    btn.setAttribute("aria-pressed", String(scope.id === activeScope?.id));
    btn.addEventListener("click", () => {
      if (findConfig.activeScopeId === scope.id) return;
      const wasRemote = isRemoteFindScope();
      findConfig.activeScopeId = scope.id;
      abortRemoteFind();
      if (wasRemote) {
        findConfig.onScopeSearch?.("", { scopeId: "cancel", jump: false, immediate: true, signal: null, setResults: () => {} });
      }
      clearRemoteFindResults();
      matches.clear();
      currentMatch.clear();
      findIndex = -1;
      for (const b of findScopeEl.querySelectorAll("button[data-find-scope]")) {
        b.setAttribute("aria-pressed", String(b.dataset.findScope === scope.id));
      }
      const nextPlaceholder = scope.placeholder || findConfig.placeholder || "在本文中查找";
      query.placeholder = nextPlaceholder;
      query.setAttribute("aria-label", nextPlaceholder);
      query.focus();
      if (panels.find.open) findInPage(true, true);
    });
    frag.append(btn);
  }
  findScopeEl.replaceChildren(frag);
  findScopeEl.hidden = false;
}

function configureFind(options = {}) {
  abortRemoteFind();
  clearRemoteFindResults();
  const placeholder = options?.placeholder || "在本文中查找";
  const scopes = Array.isArray(options?.scopes) && options.scopes.length > 0
    ? options.scopes.map(s => ({
      id: String(s.id),
      label: String(s.label || s.id),
      local: Boolean(s.local),
      placeholder: s.placeholder || placeholder
    }))
    : null;
  const defaultScope = scopes
    ? (scopes.find(s => s.id === options?.defaultScope)?.id || scopes[0].id)
    : null;

  findConfig = {
    placeholder,
    scopes,
    activeScopeId: defaultScope,
    onScopeSearch: typeof options?.onScopeSearch === "function" ? options.onScopeSearch : null,
    onSelectResult: typeof options?.onSelectResult === "function" ? options.onSelectResult : null
  };
  updateFindScopeUi();
}

function clearFind() {
  abortRemoteFind();
  clearRemoteFindResults();
  matches.clear();
  currentMatch.clear();
  findIndex = -1;
  byId("find-count").textContent = "";
  byId("find-previous").disabled = byId("find-next").disabled = true;
}

const FIND_BLOCK_TAGS = new Set([
  "p", "div", "li", "ul", "ol", "dl", "dt", "dd",
  "h1", "h2", "h3", "h4", "h5", "h6",
  "blockquote", "pre", "tr", "td", "th", "table", "thead", "tbody", "tfoot", "caption",
  "aside", "section", "article", "header", "footer", "nav", "figure", "figcaption",
  "hr", "br", "address", "main", "details", "summary"
]);
const SVG_SKIP_FIND_TAGS = new Set(["title", "desc", "defs", "metadata"]);
const SKIP_FIND_CLASSES = ["code-toolbar", "code-expand", "mermaid-status", "mermaid-canvas", "katex-mathml"];
const MAX_IN_PAGE_HIGHLIGHTS = 2000;
let findMatchesTruncated = false;

function isSkippedFindElement(el, inSvg) {
  const tag = (el.localName || el.tagName || "").toLowerCase();
  if (tag === "rt" || tag === "rp" || tag === "script" || tag === "style" || tag === "noscript" || tag === "template") return true;
  if (inSvg && SVG_SKIP_FIND_TAGS.has(tag)) return true;
  if (el.classList) {
    for (const cls of SKIP_FIND_CLASSES) {
      if (el.classList.contains(cls)) return true;
    }
  }
  if (el.hasAttribute?.("aria-hidden")) {
    const val = String(el.getAttribute("aria-hidden") ?? "").trim().toLowerCase();
    if (val !== "false" && !el.classList?.contains("katex-html") && !el.closest?.(".katex-html")) {
      return true;
    }
  }
  return false;
}

function buildSearchRegex(search) {
  const parts = search.split(/\s+/).filter(Boolean);
  if (parts.length > 1) {
    return new RegExp(parts.map(p => RegExp.escape(p)).join("\\s+"), "giu");
  }
  return new RegExp(RegExp.escape(search), "giu");
}

function collectInPageMatches(searchTerm, targetIndex = -1) {
  matches.clear();
  currentMatch.clear();
  findMatchesTruncated = false;
  const search = String(searchTerm || "").trim();
  if (!search) return [];
  const pattern = buildSearchRegex(search);
  const maxCollect = Math.max(MAX_IN_PAGE_HIGHLIGHTS, targetIndex >= 0 ? targetIndex + 1 : 0);
  const list = [];
  let parts = [];

  const scanNodeParts = segment => {
    if (!segment.length) return;
    const text = segment.map(node => node.data).join("");
    let index = 0;
    let offset = 0;
    for (const match of text.matchAll(pattern)) {
      if (list.length >= maxCollect) {
        findMatchesTruncated = true;
        return;
      }
      const end = match.index + match[0].length;
      while (offset + segment[index].length <= match.index) offset += segment[index++].length;
      const range = new Range();
      range.setStart(segment[index], match.index - offset);
      while (offset + segment[index].length < end) offset += segment[index++].length;
      range.setEnd(segment[index], end - offset);
      if (matches.size < MAX_IN_PAGE_HIGHLIGHTS) matches.add(range);
      else findMatchesTruncated = true;
      list.push(range);
    }
  };

  const flush = () => {
    if (!parts.length) return;
    scanNodeParts(parts);
    parts = [];
  };

  const walk = (node, inSvg) => {
    if (list.length >= maxCollect) {
      findMatchesTruncated = true;
      return;
    }
    for (const child of node.childNodes || []) {
      if (list.length >= maxCollect) {
        findMatchesTruncated = true;
        return;
      }
      if (child.nodeType === 3) {
        if (child.data) parts.push(child);
        continue;
      }
      if (child.nodeType !== 1) continue;
      const tag = (child.localName || child.tagName || "").toLowerCase();
      const childInSvg = inSvg || tag === "svg" || child.namespaceURI === "http://www.w3.org/2000/svg";
      if (isSkippedFindElement(child, childInSvg)) {
        if (FIND_BLOCK_TAGS.has(tag)) flush();
        continue;
      }
      if (FIND_BLOCK_TAGS.has(tag)) {
        flush();
        walk(child, childInSvg);
        flush();
      } else {
        walk(child, childInSvg);
      }
    }
  };

  walk(article, false);
  flush();
  return list;
}

function scrollRangeIntoView(selected) {
  if (!selected) return;
  selected.startContainer?.parentElement?.closest?.(".code-block.is-collapsed")?.querySelector?.(".code-expand")?.click();
  const match = selected.getBoundingClientRect?.();
  const view = manuscript.getBoundingClientRect?.();
  if (!match || !view) return;
  if (match.top < view.top + 16 || match.bottom > view.bottom - 16) {
    manuscript.scrollTop += match.top - view.top - manuscript.clientHeight * .34;
  }
}

function highlightInPageMatch(searchTerm, targetIndex = 0) {
  const list = collectInPageMatches(searchTerm, targetIndex);
  if (list.length === 0 || targetIndex < 0) return list.length;
  const clamped = Math.max(0, Math.min(targetIndex, list.length - 1));
  const selected = list[clamped];
  currentMatch.add(selected);
  scrollRangeIntoView(selected);
  return list.length;
}

function selectRemoteFindEntry(index) {
  if (index < 0 || index >= remoteFindEntries.length) return;
  for (let i = 0; i < remoteFindEntries.length; i++) {
    const active = i === index;
    remoteFindEntries[i].button.classList.toggle("is-active", active);
    if (active) remoteFindEntries[i].button.setAttribute("aria-current", "true");
    else remoteFindEntries[i].button.removeAttribute("aria-current");
  }
  remoteFindIndex = index;
  const item = remoteFindEntries[index];
  item.button.scrollIntoView?.({ block: "nearest" });
  const totalLabel = remoteFindTotal > remoteFindEntries.length
    ? `${index + 1} / ${numberFormat.format(remoteFindTotal)}`
    : `${index + 1} / ${remoteFindEntries.length}`;
  byId("find-count").textContent = totalLabel;
  findConfig.onSelectResult?.(item.hit, item.group, remoteFindQuery);
}

function renderRemoteFindResults(state, searchQuery, autoSelectFirst = false) {
  if (!findResultsEl) return;
  if (state?.loading) {
    byId("find-count").textContent = "搜索中…";
    byId("find-previous").disabled = byId("find-next").disabled = true;
    findResultsEl.setAttribute("aria-busy", "true");
    return;
  }

  findResultsEl.removeAttribute("aria-busy");
  const groups = Array.isArray(state?.groups) ? state.groups : [];
  const totalMatches = Number(state?.totalMatches) || 0;
  remoteFindEntries = [];
  remoteFindIndex = -1;
  remoteFindQuery = state?.query || searchQuery || "";
  remoteFindCompletedQuery = searchQuery;
  remoteFindTotal = totalMatches;

  const frag = document.createDocumentFragment();
  if (state?.queryTooLong) {
    const limit = Number(state.maxQueryLength) || 128;
    frag.append(element("div", "find-empty", `关键词过长（全书检索上限 ${limit} 字），请缩短后重试`));
  } else if (totalMatches === 0 || groups.length === 0) {
    const empty = element("div", "find-empty", `未找到「${remoteFindQuery}」`);
    frag.append(empty);
  } else {
    for (const group of groups) {
      const section = element("section", "find-group");
      const head = element("div", "find-group-head");
      const title = element("span", "find-group-title", group.title || `第 ${(group.spineIndex ?? 0) + 1} 节`);
      const count = element("span", "find-group-count", `${numberFormat.format(group.totalInChapter || group.hits?.length || 0)} 处`);
      head.append(title, count);
      section.append(head);

      for (const hit of group.hits || []) {
        const idx = remoteFindEntries.length;
        const btn = element("button", "find-hit");
        btn.type = "button";
        btn.setAttribute("role", "option");
        const snippet = element("span", "find-hit-snippet");
        if (hit.before) snippet.append(document.createTextNode(hit.before));
        if (hit.match) snippet.append(element("mark", "find-hit-mark", hit.match));
        if (hit.after) snippet.append(document.createTextNode(hit.after));
        btn.append(snippet);
        btn.addEventListener("click", () => selectRemoteFindEntry(idx));
        section.append(btn);
        remoteFindEntries.push({ hit, group, button: btn });
      }
      frag.append(section);
    }

    if (state?.truncated) {
      frag.append(element(
        "div",
        "find-truncated-note",
        `已展示前 ${remoteFindEntries.length} 条（共 ${numberFormat.format(totalMatches)} 处），可输入更具体关键词缩小范围`
      ));
    }
  }

  findResultsEl.replaceChildren(frag);
  findResultsEl.hidden = false;
  panels.find?.classList?.add("has-results");
  byId("find-count").textContent = totalMatches > 0 ? `${numberFormat.format(totalMatches)} 处` : "0 处";
  byId("find-previous").disabled = byId("find-next").disabled = remoteFindEntries.length === 0;
  if (autoSelectFirst && remoteFindEntries.length > 0) {
    selectRemoteFindEntry(0);
  }
}

function runRemoteScopeSearch(search, { jump = false, immediate = false } = {}) {
  abortRemoteFind();
  const ac = new AbortController();
  scopeSearchAbortController = ac;
  const scope = getActiveFindScope();

  if (!search) {
    clearRemoteFindResults();
    matches.clear();
    currentMatch.clear();
    byId("find-count").textContent = "";
    byId("find-previous").disabled = byId("find-next").disabled = true;
    findConfig.onScopeSearch?.("", {
      scopeId: scope?.id,
      jump,
      immediate: true,
      signal: ac.signal,
      setResults: () => {}
    });
    return;
  }

  findConfig.onScopeSearch(search, {
    scopeId: scope?.id,
    jump,
    immediate,
    signal: ac.signal,
    setResults: state => {
      if (ac.signal.aborted || !panels.find.open || !isRemoteFindScope()) return;
      renderRemoteFindResults(state, search, Boolean(jump && immediate));
    }
  });
}

function findInPage(jump = false, immediate = false) {
  const search = query.value.trim();
  if (isRemoteFindScope()) {
    runRemoteScopeSearch(search, { jump, immediate });
    return;
  }
  if (!findConfig.scopes && typeof findConfig.onScopeSearch === "function" && findConfig.onScopeSearch(search, { jump }) === true) {
    return;
  }
  clearRemoteFindResults();
  collectInPageMatches(search);
  findIndex = jump ? 0 : Math.max(0, Math.min(findIndex, matches.size - 1));
  highlightMatch(jump);
}

function highlightMatch(jump) {
  currentMatch.clear();
  const selected = [...matches][findIndex];
  const totalText = findMatchesTruncated ? `${numberFormat.format(matches.size)}+` : `${matches.size}`;
  byId("find-count").textContent = query.value.trim() ? `${selected ? findIndex + 1 : 0} / ${totalText}` : "";
  byId("find-previous").disabled = byId("find-next").disabled = matches.size === 0;
  if (!selected) return;
  currentMatch.add(selected);
  if (jump) scrollRangeIntoView(selected);
}

function nextMatch(direction) {
  if (isRemoteFindScope()) {
    const search = query.value.trim();
    if (!search) return;
    if (remoteFindCompletedQuery !== search) {
      runRemoteScopeSearch(search, { jump: true, immediate: true });
      return;
    }
    if (remoteFindEntries.length === 0) return;
    const nextIdx = remoteFindIndex < 0
      ? (direction >= 0 ? 0 : remoteFindEntries.length - 1)
      : (remoteFindIndex + direction + remoteFindEntries.length) % remoteFindEntries.length;
    selectRemoteFindEntry(nextIdx);
    return;
  }
  if (!matches.size) return;
  findIndex = (findIndex + direction + matches.size) % matches.size;
  highlightMatch(true);
}

const codeFontPriority = /^(jetbrains mono|fira code|cascadia|consolas|maple mono|sarasa mono|lxgw wenkai mono|iosevka|source code pro|hack|menlo|monaco|ubuntu mono|ibm plex mono|inconsolata|victor mono|courier)/i;

function populateFonts(fonts) {
  const bodySelect = byId("body-font");
  const codeSelect = byId("code-font");
  const makeOption = font => {
    const option = element("option", "", font.label);
    option.value = font.css;
    return option;
  };
  bodySelect.replaceChildren(makeOption({ css: "", label: "跟随上方字形预设（默认）" }), ...fonts.map(makeOption));
  const preferred = fonts.filter(font => codeFontPriority.test(font.css) || /\b(mono|code|console)\b/i.test(font.css));
  const others = fonts.filter(font => !preferred.includes(font));
  const codeItems = [makeOption({ css: "", label: "Cascadia Code（默认）" })];
  if (preferred.length) {
    const group = element("optgroup");
    group.label = "推荐编程 / 等宽字体";
    group.append(...preferred.map(makeOption));
    codeItems.push(group);
  }
  if (others.length) {
    const group = element("optgroup");
    group.label = "本机其他字体";
    group.append(...others.map(makeOption));
    codeItems.push(group);
  }
  codeSelect.replaceChildren(...codeItems);
  syncFontSelect(bodySelect, reading.bodyFont);
  syncFontSelect(codeSelect, reading.codeFont);
}

function syncFontSelect(select, value) {
  const target = value || "";
  if (target && ![...select.options].some(option => option.value === target)) {
    const missing = element("option", "", `${target}（未安装）`);
    missing.value = target;
    select.append(missing);
  }
  select.value = target;
}

function applySettings(settings, dark, accent, inset) {
  reading = { contentWidth: 820, outlineOpen: true, autoPromoteRecent: false, rememberProgress: false, bodyFont: "", codeFont: "", ...settings };
  const root = document.documentElement;
  const themeChanged = root.dataset.theme !== (dark ? "dark" : "light");
  root.dataset.theme = dark ? "dark" : "light";
  if (typeof inset === "number" && inset !== sidebarInset) {
    sidebarInset = Math.max(0, inset);
    root.classList.add("is-sidebar-instant");
    root.style.setProperty("--sidebar-inset", `${sidebarInset}px`);
    root.getBoundingClientRect();
    root.classList.remove("is-sidebar-instant");
  }
  if (accent) activeAccent = accent;
  const palette = dark ? activeAccent?.dark : activeAccent?.light;
  if (palette?.text) root.style.setProperty("--ui-accent-text", palette.text);
  if (palette?.fill) root.style.setProperty("--ui-accent", palette.fill);
  if (palette?.onFill) root.style.setProperty("--ui-on-accent", palette.onFill);
  root.dataset.font = reading.font;
  const fullWidth = reading.contentWidth === 0;
  root.dataset.fullwidth = String(fullWidth);
  if (!fullWidth) root.style.setProperty("--content-width", `${reading.contentWidth}px`);
  root.style.setProperty("--reading-size", `${reading.fontSize}px`);
  if (reading.bodyFont) root.style.setProperty("--reading-font", `"${reading.bodyFont}", ${reading.font === "serif" ? "var(--serif)" : "var(--sans)"}`);
  else root.style.removeProperty("--reading-font");
  if (reading.codeFont) root.style.setProperty("--mono", `"${reading.codeFont}", "Cascadia Code", Consolas, "Microsoft YaHei UI", monospace`);
  else root.style.removeProperty("--mono");
  byId("font-size").value = reading.fontSize;
  byId("font-size-value").textContent = reading.fontSize;
  syncFontSelect(byId("body-font"), reading.bodyFont);
  syncFontSelect(byId("code-font"), reading.codeFont);
  for (const button of document.querySelectorAll("[data-setting]"))
    button.setAttribute("aria-pressed", String(
      button.dataset.setting === "font" && reading.bodyFont
        ? false
        : String(reading[button.dataset.setting]) === button.dataset.value));
  for (const button of document.querySelectorAll("[data-width]")) {
    const preset = Number(button.dataset.width);
    const active = preset === 0
      ? reading.contentWidth === 0
      : reading.contentWidth > 0 && Math.abs(reading.contentWidth - preset) <= 40;
    button.setAttribute("aria-pressed", String(active));
  }
  byId("promote-recent-switch")?.setAttribute("aria-checked", String(Boolean(reading.autoPromoteRecent)));
  byId("remember-progress-switch")?.setAttribute("aria-checked", String(Boolean(reading.rememberProgress)));
  syncOutlineLayout();
  activeRenderer?.onStateChange?.({ type: "settings", reading: { ...reading }, dark: Boolean(dark), themeChanged });
}

function syncOutlineLayout() {
  const hasOutline = hasActiveSession && (customOutline ? customOutline.items.length > 0 : headings.length > 0);
  outlineShell.hidden = !hasOutline;
  if (!hasOutline) {
    manuscript.style.setProperty("--outline-clearance", "0px");
    return;
  }
  const open = Boolean(reading.outlineOpen);
  outlineCard.hidden = !open;
  outlinePill.hidden = open;
  manuscript.style.setProperty("--outline-clearance", open && visibleWidth() > 960 ? "256px" : "0px");
}

function captureSidebarAnchor() {
  if (manuscript.hidden || !article.children.length || manuscript.scrollTop <= 2) return null;
  const manuscriptTop = manuscript.getBoundingClientRect().top;
  const threshold = manuscriptTop + 28;
  let target = article.firstElementChild;
  for (const child of article.children) {
    if (child.getBoundingClientRect().bottom >= threshold) {
      target = child;
      break;
    }
  }
  return target ? { element: target, offset: target.getBoundingClientRect().top - manuscriptTop } : null;
}

function restoreSidebarAnchor(anchor) {
  if (!anchor?.element?.isConnected || manuscript.hidden) return;
  const delta = (anchor.element.getBoundingClientRect().top - manuscript.getBoundingClientRect().top) - anchor.offset;
  if (Math.abs(delta) > 0.5) setManuscriptScrollTop(Math.max(0, manuscript.scrollTop + delta));
  refreshActiveHeading();
  spotlight.onScroll();
}

function stopSidebarAnchor() {
  if (sidebarAnchorFrame) {
    cancelAnimationFrame(sidebarAnchorFrame);
    sidebarAnchorFrame = 0;
  }
}

function trackSidebarAnchor(anchor) {
  stopSidebarAnchor();
  if (!anchor) return;
  const start = performance.now();
  let expectedScrollTop = manuscript.scrollTop;
  const tick = now => {
    if (!anchor.element.isConnected || manuscript.hidden || Math.abs(manuscript.scrollTop - expectedScrollTop) > 2) {
      sidebarAnchorFrame = 0;
      return;
    }
    restoreSidebarAnchor(anchor);
    expectedScrollTop = manuscript.scrollTop;
    if (now - start < 240) {
      sidebarAnchorFrame = requestAnimationFrame(tick);
    } else {
      sidebarAnchorFrame = 0;
    }
  };
  sidebarAnchorFrame = requestAnimationFrame(tick);
}

function applySidebarInset(inset, instant) {
  hideRefPopover(true);
  stopSidebarAnchor();
  const nextInset = Math.max(0, Number(inset) || 0);
  if (nextInset === sidebarInset) return;

  const anchor = !manuscript.hidden ? captureSidebarAnchor() : null;
  sidebarInset = nextInset;
  const root = document.documentElement;
  if (instant || reduceMotionQuery.matches) {
    root.classList.add("is-sidebar-instant");
    root.style.setProperty("--sidebar-inset", `${sidebarInset}px`);
    syncOutlineLayout();
    manuscript.getBoundingClientRect();
    root.classList.remove("is-sidebar-instant");
    restoreSidebarAnchor(anchor);
    return;
  }

  root.style.setProperty("--sidebar-inset", `${sidebarInset}px`);
  syncOutlineLayout();
  trackSidebarAnchor(anchor);
}

function showWidthToast(label) {
  clearTimeout(widthToastTimer);
  widthToast.textContent = label;
  widthToast.hidden = false;
  widthToastTimer = setTimeout(() => { widthToast.hidden = true; }, 1100);
}

function showPanel(name, toggle = true) {
  if (name === "find" && !hasActiveSession) return;
  const panel = panels[name];
  const wasOpen = panel.open;
  for (const other of Object.values(panels)) if (other !== panel) other.close();
  if (wasOpen && toggle) {
    panel.close();
    return;
  }
  if (!panel.open) panel.show();
  if (panel === panels.find) {
    spotlight.suspend("find");
    query.focus();
    query.select();
    if (!(wasOpen && isRemoteFindScope() && remoteFindCompletedQuery === query.value.trim())) {
      findInPage(false, true);
    }
  }
}

function showNotice(message) {
  clearTimeout(noticeTimer);
  notice.textContent = message;
  notice.hidden = false;
  noticeTimer = setTimeout(() => { notice.hidden = true; }, 5000);
}

function setOutlineOpen(open) {
  reading = { ...reading, outlineOpen: open };
  syncOutlineLayout();
  send("settings", { reading });
}

document.addEventListener("click", event => {
  for (const panel of [panels.typography, panels.theme]) {
    if (panel.open && !panel.contains(event.target)) panel.close();
  }
  if (event.defaultPrevented) return;
  const image = event.target.closest("#article img");
  if (image && image.src) {
    const clone = element("img");
    clone.src = image.src;
    clone.alt = image.alt || "";
    openLightbox(clone, image.alt || image.title || "图片预览", false, image);
    return;
  }
  const button = event.target.closest("button");
  if (button?.dataset.action) send(button.dataset.action, { path: button.dataset.path });
  if (button?.hasAttribute("data-close")) button.closest("dialog").close();
  if (button?.dataset.setting) {
    const { setting, value } = button.dataset;
    reading = setting === "font" ? { ...reading, font: value, bodyFont: "" } : { ...reading, [setting]: value };
    applySettings(reading, document.documentElement.dataset.theme === "dark");
    send("settings", { reading });
  }
  if (button?.dataset.width !== undefined) {
    const contentWidth = Number(button.dataset.width);
    reading = { ...reading, contentWidth };
    applySettings(reading, document.documentElement.dataset.theme === "dark");
    send("settings", { reading });
  }
  const anchor = event.target.closest("a");
  if (!anchor || anchor.dataset.outlineId !== undefined) return;
  const target = anchor.getAttribute("href");
  if (!target) return;
  event.preventDefault();
  if (anchor.dataset.peek && anchor.dataset.targetId) {
    if (anchor.id && anchor.classList.contains("is-footnote")) {
      lastFootnoteReturn.set(anchor.dataset.targetId, anchor.id);
    }
    jumpToTarget(anchor.dataset.targetId);
    return;
  }
  if (anchor.dataset.fnBack) {
    const returnId = lastFootnoteReturn.get(anchor.dataset.fnBack) || target.slice(1);
    jumpToTarget(returnId);
    return;
  }
  if (target.startsWith("#")) {
    const dest = findTargetElement(target.slice(1));
    if (dest) {
      hideRefPopover(true);
      dest.scrollIntoView({ block: "start" });
      spotlight.focusElement(dest, { pin: true, scrollGraceMs: 520 });
      if (visibleWidth() <= 920) setOutlineOpen(false);
    }
    return;
  }
  send("externalLink", { url: anchor.href });
});

article.addEventListener("pointerover", event => {
  const badge = event.target.closest("[data-peek]");
  if (badge && article.contains(badge)) scheduleRefPopoverShow(badge);
});
article.addEventListener("pointerout", event => {
  const badge = event.target.closest("[data-peek]");
  if (!badge) return;
  const nextTarget = event.relatedTarget;
  if (nextTarget && (badge.contains(nextTarget) || refPopover.contains(nextTarget))) return;
  hideRefPopover();
});
article.addEventListener("focusin", event => {
  const badge = event.target.closest("[data-peek]");
  if (badge) showRefPopover(badge);
});
article.addEventListener("focusout", event => {
  const badge = event.target.closest("[data-peek]");
  if (!badge) return;
  if (event.relatedTarget && refPopover.contains(event.relatedTarget)) return;
  hideRefPopover();
});
refPopover.addEventListener("pointerenter", () => clearTimeout(popoverState.hideTimer));
refPopover.addEventListener("pointerleave", event => {
  if (event.relatedTarget && popoverState.trigger?.contains(event.relatedTarget)) return;
  hideRefPopover();
});
refPopoverJump.addEventListener("click", () => {
  const entry = popoverState.entry;
  if (!entry) return;
  if (typeof entry.onJump === "function") {
    const trigger = popoverState.trigger;
    hideRefPopover(true);
    entry.onJump(entry, trigger);
    return;
  }
  const targetId = entry.targetId;
  if (!targetId) return;
  if (popoverState.trigger?.id && popoverState.trigger.classList.contains("is-footnote")) {
    lastFootnoteReturn.set(targetId, popoverState.trigger.id);
  }
  jumpToTarget(targetId);
});
refPopoverCopy.addEventListener("click", async () => {
  const text = popoverState.resolvedCopyText || await popoverState.entry?.getCopyText?.();
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    setPopoverCopyIcon(true);
    setTimeout(() => setPopoverCopyIcon(false), 1400);
  } catch {
    showNotice("无法访问剪贴板");
  }
});

document.addEventListener("selectionchange", () => {
  if (typeof window.getSelection !== "function") return;
  const selection = window.getSelection();
  const hasSelection = Boolean(
    selection &&
    !selection.isCollapsed &&
    String(selection.toString?.() ?? "").trim().length > 0 &&
    ((selection.anchorNode && article.contains(selection.anchorNode)) ||
      (selection.focusNode && article.contains(selection.focusNode)))
  );
  if (hasSelection) spotlight.suspend("selection");
  else spotlight.unsuspend("selection");
});

article.addEventListener("toggle", event => {
  if ((event.target?.tagName || "").toUpperCase() === "DETAILS") {
    spotlight.sync();
  }
}, true);

document.addEventListener("keydown", event => {
  if (event.key === "Escape") {
    if (!refPopover.hidden) {
      hideRefPopover(true);
    } else if (lightbox.open) {
      lightbox.close();
    } else if (Object.values(panels).some(panel => panel?.open)) {
      for (const panel of Object.values(panels)) if (panel?.open) panel.close();
    } else if (spotlight.isEnabled()) {
      spotlight.setEnabled(false, { notify: true });
      event.preventDefault();
    }
    return;
  }
  if (event.key === "F8" && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
    if (!event.repeat) spotlight.toggle({ notify: true });
    event.preventDefault();
    return;
  }
  if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === "l") {
    if (!event.repeat) spotlight.toggle({ notify: true });
    event.preventDefault();
    return;
  }
  if (!event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
      (event.key === "ArrowUp" || event.key === "ArrowDown")) {
    if (!spotlight.isActive()) return;
    if (lightbox.open || Object.values(panels).some(panel => panel?.open)) return;
    const tag = event.target?.tagName?.toLowerCase();
    if (
      tag === "input" ||
      tag === "textarea" ||
      tag === "select" ||
      event.target?.isContentEditable ||
      event.target?.closest?.("input, textarea, select, [contenteditable], dialog, #outline-shell")
    ) {
      return;
    }
    if (!refPopover.hidden) hideRefPopover(true);
    if (spotlight.step(event.key === "ArrowDown" ? 1 : -1)) event.preventDefault();
    return;
  }
  if (!event.ctrlKey || event.altKey || event.metaKey) return;
  const key = event.key.toLowerCase();
  if (key === "f") showPanel("find", false);
  else if (key === "o") send("openFile");
  else if (key === "home") send("home");
  else if (key === "b") send("toggleSidebar");
  else return;
  event.preventDefault();
});

byId("font-size").addEventListener("input", event => {
  reading = { ...reading, fontSize: event.target.valueAsNumber };
  applySettings(reading, document.documentElement.dataset.theme === "dark");
});
byId("font-size").addEventListener("change", () => send("settings", { reading }));
for (const [id, key] of [["body-font", "bodyFont"], ["code-font", "codeFont"]]) {
  byId(id).addEventListener("change", event => {
    reading = { ...reading, [key]: event.target.value };
    applySettings(reading, document.documentElement.dataset.theme === "dark");
    send("settings", { reading });
  });
}
byId("outline-collapse").addEventListener("click", () => setOutlineOpen(false));
outlinePill.addEventListener("click", () => setOutlineOpen(true));
byId("promote-recent-switch").addEventListener("click", () => {
  reading = { ...reading, autoPromoteRecent: !reading.autoPromoteRecent };
  applySettings(reading, document.documentElement.dataset.theme === "dark");
  send("settings", { reading });
});
byId("remember-progress-switch").addEventListener("click", () => {
  reading = { ...reading, rememberProgress: !reading.rememberProgress };
  applySettings(reading, document.documentElement.dataset.theme === "dark");
  send("settings", { reading });
  if (reading.rememberProgress) flushProgressSave();
});
const zoomLightbox = delta => {
  const prevScale = lightboxState.scale;
  const nextScale = Math.min(5, Math.max(0.25, Number((prevScale + delta).toFixed(2))));
  if (nextScale === prevScale) return;
  const factor = nextScale / prevScale;
  lightboxState.scale = nextScale;
  lightboxState.x *= factor;
  lightboxState.y *= factor;
  updateLightboxTransform();
};
byId("lightbox-zoom-in").addEventListener("click", () => zoomLightbox(0.25));
byId("lightbox-zoom-out").addEventListener("click", () => zoomLightbox(-0.25));
byId("lightbox-reset").addEventListener("click", resetLightboxView);
lightboxStage.addEventListener("wheel", event => {
  event.preventDefault();
  zoomLightbox(event.deltaY < 0 ? 0.15 : -0.15);
}, { passive: false });
lightboxStage.addEventListener("pointerdown", event => {
  if (event.button !== 0) return;
  if (event.target === lightboxStage) {
    lightbox.close();
    return;
  }
  lightboxStage.setPointerCapture(event.pointerId);
  lightboxStage.classList.add("is-panning");
  const startX = event.clientX - lightboxState.x;
  const startY = event.clientY - lightboxState.y;
  const onMove = moveEvent => {
    lightboxState.x = moveEvent.clientX - startX;
    lightboxState.y = moveEvent.clientY - startY;
    updateLightboxTransform();
  };
  const onEnd = () => {
    lightboxStage.classList.remove("is-panning");
    lightboxStage.removeEventListener("pointermove", onMove);
    lightboxStage.removeEventListener("pointerup", onEnd);
    lightboxStage.removeEventListener("pointercancel", onEnd);
  };
  lightboxStage.addEventListener("pointermove", onMove);
  lightboxStage.addEventListener("pointerup", onEnd);
  lightboxStage.addEventListener("pointercancel", onEnd);
});
lightboxStage.addEventListener("dblclick", resetLightboxView);

window.addEventListener("pagehide", flushProgressSave);
window.addEventListener("resize", () => {
  syncOutlineLayout();
  if (!refPopover.hidden) hideRefPopover(true);
  spotlight.onScroll();
});

for (const rail of document.querySelectorAll(".resize-rail")) {
  const direction = Number(rail.dataset.resize);
  rail.addEventListener("pointerdown", event => {
    if (event.button !== 0) return;
    event.preventDefault();
    stopSidebarAnchor();
    rail.setPointerCapture(event.pointerId);
    document.body.classList.add("is-resizing");
    const startX = event.clientX;
    const startWidth = page.getBoundingClientRect().width;
    const maxAvailable = Math.max(620, manuscript.clientWidth - sidebarInset - 16);
    const onMove = moveEvent => {
      const nextWidth = Math.round(Math.min(maxAvailable, Math.max(620, startWidth + (moveEvent.clientX - startX) * direction * 2)));
      reading = { ...reading, contentWidth: nextWidth };
      applySettings(reading, document.documentElement.dataset.theme === "dark");
      showWidthToast(`阅读视幅 ${nextWidth}px`);
    };
    const onEnd = () => {
      document.body.classList.remove("is-resizing");
      rail.removeEventListener("pointermove", onMove);
      rail.removeEventListener("pointerup", onEnd);
      rail.removeEventListener("pointercancel", onEnd);
      send("settings", { reading });
    };
    rail.addEventListener("pointermove", onMove);
    rail.addEventListener("pointerup", onEnd);
    rail.addEventListener("pointercancel", onEnd);
  });
  rail.addEventListener("dblclick", () => {
    reading = { ...reading, contentWidth: 820 };
    applySettings(reading, document.documentElement.dataset.theme === "dark");
    showWidthToast("已恢复默认视幅 820px");
    send("settings", { reading });
  });
}

query.addEventListener("input", () => findInPage(true));
query.addEventListener("keydown", event => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  nextMatch(event.shiftKey ? -1 : 1);
});
byId("find-previous").addEventListener("click", () => nextMatch(-1));
byId("find-next").addEventListener("click", () => nextMatch(1));
panels.find.addEventListener("close", () => {
  const wasRemote = isRemoteFindScope();
  abortRemoteFind();
  if (wasRemote) {
    findConfig.onScopeSearch?.("", { scopeId: "cancel", jump: false, immediate: true, signal: null, setResults: () => {} });
  }
  clearRemoteFindResults();
  matches.clear();
  currentMatch.clear();
  spotlight.unsuspend("find", { resetPin: true });
});

const readerHostApi = Object.freeze({
  article,
  manuscript,
  page,
  metadata: byId("metadata"),
  sendPluginMessage,
  openExternalLink: url => send("externalLink", { url }),
  openLightbox,
  enhanceTable,
  showNotice,
  showManuscript() {
    welcome.hidden = true;
    manuscript.hidden = false;
    spotlight.unsuspend("welcome");
  },
  getReadingState: () => ({
    reading: { ...reading },
    dark: document.documentElement.dataset.theme === "dark",
    sidebarInset
  }),
  setScrollTop: setManuscriptScrollTop,
  setOutline,
  setActiveOutlineId,
  clearOutline,
  registerPeekEntries,
  hideRefPopover,
  configureFind,
  refreshFind: (jump = false) => {
    if (!panels.find.open) return;
    if (isRemoteFindScope()) {
      const search = query.value.trim();
      if (search) highlightInPageMatch(search, -1);
      else {
        matches.clear();
        currentMatch.clear();
      }
      return;
    }
    findInPage(jump);
  },
  highlightInPageMatch,
  isFindOpen: () => Boolean(panels.find.open),
  clearFind,
  syncContent: options => spotlight.sync(options),
  focusSpotlightElement: (el, options) => spotlight.focusElement(el, options)
});

function resetShellSession() {
  if (progressRestoreFrame) {
    cancelAnimationFrame(progressRestoreFrame);
    progressRestoreFrame = 0;
  }
  stopSidebarAnchor();
  hideRefPopover(true);
  stopAnchorSession();
  clearTimeout(progressTimer);
  progressTimer = undefined;
  clearOutline();
  registerPeekEntries(new Map());
  configureFind();
  clearFind();
  spotlight.clear();
  article.replaceChildren();
  byId("metadata").replaceChildren();
}

const markdownRenderer = {
  mount(payload) {
    renderDocument(payload.document, Boolean(payload.live), payload.progress);
  },
  handleMessage(kind, payload) {
    if (kind === "refreshMedia") refreshMedia(payload.tick, payload.paths);
  },
  onStateChange(change) {
    if (change.themeChanged) refreshMermaidDiagrams();
  },
  onScroll() {
    refreshActiveHeading();
  },
  saveProgress() {
    if (!reading.rememberProgress || !activeDocument || activeDocument.isExample || !activeDocument.path) return;
    const maxScroll = manuscript.scrollHeight - manuscript.clientHeight;
    const ratio = maxScroll > 0 && manuscript.scrollTop >= 40 ? Math.min(1, manuscript.scrollTop / maxScroll) : 0;
    send("progress", { path: activeDocument.path, ratio });
  },
  unmount() {
    activeDocument = undefined;
    blocks = [];
    activeMacros = {};
    lastFootnoteReturn = new Map();
    resetShellSession();
  }
};

function loadRenderer(format, pluginId) {
  if (format === "markdown" || format === "latex") return Promise.resolve(markdownRenderer);
  const key = pluginId || format;
  if (!/^[a-z0-9-]+$/.test(key)) return Promise.reject(new Error(`Unsupported renderer plugin: ${key}`));
  if (!loadedPlugins.has(key)) {
    const promise = import(`./plugins/${key}/index.js`).then(async mod => {
      const factory = mod.createRenderer || mod.default;
      const instance = typeof factory === "function" ? await factory(readerHostApi) : factory;
      if (!instance || typeof instance.mount !== "function" || typeof instance.unmount !== "function") {
        throw new Error(`Invalid renderer plugin: ${key}`);
      }
      return instance;
    }).catch(error => {
      loadedPlugins.delete(key);
      throw error;
    });
    loadedPlugins.set(key, promise);
  }
  return loadedPlugins.get(key);
}

async function mountDocumentMessage(message) {
  const format = message.format || message.document?.format || "markdown";
  const pluginId = message.pluginId || (format === "markdown" || format === "latex" ? "text" : format);
  const isInPlaceLiveReload = Boolean(
    message.live &&
    activeRenderer === markdownRenderer &&
    activeDocument?.path &&
    activeDocument.path === message.document?.path
  );

  if (isInPlaceLiveReload) {
    markdownRenderer.mount(message, readerHostApi);
    return;
  }

  flushProgressSave();
  const epoch = ++renderEpoch;
  if (activeRenderer) {
    activeRenderer.unmount();
    activeRenderer = null;
    activePluginId = null;
  }
  hasActiveSession = false;

  let renderer = null;
  try {
    renderer = await loadRenderer(format, pluginId);
    if (epoch !== renderEpoch) return;
    hasActiveSession = true;
    await renderer.mount(message, readerHostApi);
    if (epoch !== renderEpoch) {
      try { renderer.unmount(); } catch {}
      resetShellSession();
      hasActiveSession = false;
      return;
    }
    activeRenderer = renderer;
    activePluginId = pluginId;
    syncOutlineLayout();
  } catch (error) {
    if (renderer) {
      try { renderer.unmount(); } catch {}
    }
    if (epoch !== renderEpoch) return;
    resetShellSession();
    hasActiveSession = false;
    activeRenderer = null;
    activePluginId = null;
    showNotice(`无法加载文档渲染器：${error?.message || error}`);
  }
}

function goHome() {
  flushProgressSave();
  renderEpoch++;
  if (activeRenderer) {
    activeRenderer.unmount();
    activeRenderer = null;
    activePluginId = null;
  }
  hasActiveSession = false;
  spotlight.suspend("welcome");
  resetShellSession();
  manuscript.hidden = true;
  outlineShell.hidden = true;
  manuscript.style.setProperty("--outline-clearance", "0px");
  welcome.hidden = false;
  panels.find.close();
}

function showDocumentErrorCard(message) {
  flushProgressSave();
  renderEpoch++;
  if (activeRenderer) {
    activeRenderer.unmount();
    activeRenderer = null;
    activePluginId = null;
  }
  hasActiveSession = false;
  resetShellSession();
  panels.find.close();
  if (lightbox.open) lightbox.close();
  outlineShell.hidden = true;
  manuscript.style.setProperty("--outline-clearance", "0px");
  welcome.hidden = true;
  manuscript.hidden = false;

  const isDrm = message.kind === "DrmProtected";
  const card = element("section", "doc-error-card");
  card.setAttribute("role", "alert");

  const eyebrow = element("div", "doc-error-eyebrow", isDrm ? "DRM 保护提示" : "无法打开文档");
  const title = element("h1", "doc-error-title", message.title || "无法读取该文档");
  card.append(eyebrow, title);

  if (message.bookTitle || message.bookAuthor) {
    const metaText = [message.bookTitle, message.bookAuthor].filter(Boolean).join(" · ");
    card.append(element("p", "doc-error-book", metaText));
  }

  if (message.message) {
    card.append(element("p", "doc-error-desc", message.message));
  }

  const actions = element("div", "doc-error-actions");
  const openBtn = element("button", "primary", "打开其他文件");
  openBtn.type = "button";
  openBtn.dataset.action = "openFile";
  const homeBtn = element("button", "", "返回首页");
  homeBtn.type = "button";
  homeBtn.dataset.action = "home";
  actions.append(openBtn, homeBtn);
  card.append(actions);

  article.replaceChildren(card);
  setManuscriptScrollTop(0);
  spotlight.unsuspend("welcome");
  spotlight.sync({ exempt: true });
}

bridge.addEventListener("message", event => {
  const message = event.data;
  switch (message.type) {
    case "fonts": populateFonts(message.fonts); break;
    case "settings": applySettings(message.reading, message.dark, message.accent, message.sidebarInset); break;
    case "panel": showPanel(message.panel); break;
    case "error":
      if (message.kind && message.kind !== "Generic") showDocumentErrorCard(message);
      else showNotice(message.message);
      break;
    case "document": void mountDocumentMessage(message); break;
    case "refreshMedia": activeRenderer?.handleMessage?.("refreshMedia", message); break;
    case "plugin":
      if (activeRenderer && activePluginId === message.pluginId) {
        activeRenderer.handleMessage?.(message.kind, message.payload);
      }
      break;
    case "sidebar": applySidebarInset(message.inset, message.instant); break;
    case "spotlight": spotlight.setEnabled(Boolean(message.enabled), { notify: false }); break;
    case "home": goHome(); break;
    case "recent":
      byId("recent-section").hidden = message.recent.length === 0;
      byId("recent-list").replaceChildren(...message.recent.map(recent => {
        const item = element("li", "recent-item");
        const button = element("button", "recent-link");
        button.dataset.action = "openRecent";
        button.dataset.path = recent.path;
        button.title = recent.path;
        const folder = recent.path.replace(/[\\/][^\\/]+$/, "");
        button.append(element("span", "", recent.displayName || recent.name), element("small", "", folder));
        const remove = element("button", "recent-remove", "×");
        remove.type = "button";
        remove.dataset.action = "removeRecent";
        remove.dataset.path = recent.path;
        remove.title = "移除此条记录";
        remove.setAttribute("aria-label", "移除此条记录");
        item.append(button, remove);
        return item;
      }));
      break;
  }
});
document.addEventListener("dragover", event => {
  if (event.dataTransfer?.types?.includes("Files")) event.preventDefault();
});
document.addEventListener("drop", event => {
  const files = event.dataTransfer?.files;
  if (!files?.length) return;
  event.preventDefault();
  bridge.postMessageWithAdditionalObjects({ action: "drop" }, Array.from(files));
});

send("ready");
