import { buildEpubResourceUrl, resolveArchiveHref, toEpubDomId } from "./parser.js";

const DUOKAN_FONT_MAP = new Map([
  ["dk-songti", "var(--serif)"],
  ["dk-fangsong", '"FangSong", "STFangsong", var(--serif)'],
  ["dk-kaiti", '"KaiTi", "STKaiti", var(--serif)'],
  ["dk-heiti", "var(--sans)"],
  ["dk-symbol", '"Segoe UI Symbol", "Cambria Math", var(--reading-font)'],
  ["dk-code", "var(--mono)"],
  ["dk-xiheiti", "var(--sans)"],
  ["dk-seriffallback", "var(--serif)"]
]);

const DROPPED_PROPERTIES = new Set([
  "z-index",
  "writing-mode",
  "-webkit-writing-mode",
  "-epub-writing-mode",
  "text-orientation",
  "-webkit-text-orientation",
  "page-break-before",
  "page-break-after",
  "break-before",
  "break-after",
  "cursor",
  "user-select",
  "-webkit-user-select",
  "pointer-events",
  "behavior",
  "-moz-binding"
]);

const ROOT_DROPPED_PROPERTIES = new Set([
  "background",
  "background-color",
  "background-image",
  "background-size",
  "background-position",
  "background-repeat",
  "background-attachment",
  "color",
  "font",
  "font-family",
  "font-size",
  "line-height",
  "width",
  "min-width",
  "max-width",
  "height",
  "min-height",
  "max-height",
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "padding",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "overflow",
  "overflow-x",
  "overflow-y"
]);

const SAFE_FONT_WEIGHT_RE = /^(?:normal|bold|bolder|lighter|[1-9]00(?:\s+[1-9]00)?)$/;
const SAFE_FONT_STYLE_RE = /^(?:normal|italic|oblique(?:\s+-?[0-9.]+deg)?)$/;
const SAFE_FONT_STRETCH_RE = /^(?:normal|ultra-condensed|extra-condensed|condensed|semi-condensed|semi-expanded|expanded|extra-expanded|ultra-expanded|[0-9.]+%(?:\s+[0-9.]+%)?)$/;
const SAFE_UNICODE_RANGE_RE = /^[Uu]\+[0-9a-fA-F?,\s-]+$/;
const SAFE_FORMAT_RE = /^format\(\s*(?:"[a-zA-Z0-9_-]+"|'[a-zA-Z0-9_-]+'|[a-zA-Z0-9_-]+)\s*\)$/;

export function stripCssComments(css) {
  let out = "";
  let i = 0;
  let quote = null;
  while (i < css.length) {
    const ch = css[i];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < css.length) {
        out += css[++i];
      } else if (ch === quote) {
        quote = null;
      }
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      if (end < 0) break;
      i = end + 2;
      out += " ";
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function splitTopLevel(input, delimiter) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let quote = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === "\\") { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "(" || ch === "[" || ch === "{") { depth++; continue; }
    if (ch === ")" || ch === "]" || ch === "}") { depth = Math.max(0, depth - 1); continue; }
    if (depth === 0 && ch === delimiter) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function hasBalancedDelimiters(text) {
  let parens = 0;
  let brackets = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "{" || ch === "}" || ch === ";") return false;
    if (ch === "(") parens++;
    else if (ch === ")") { parens--; if (parens < 0) return false; }
    else if (ch === "[") brackets++;
    else if (ch === "]") { brackets--; if (brackets < 0) return false; }
  }
  return quote === null && parens === 0 && brackets === 0;
}

function parseCssBlocks(css) {
  const rules = [];
  let i = 0;
  const len = css.length;

  while (i < len) {
    while (i < len && /\s/.test(css[i])) i++;
    if (i >= len) break;

    let quote = null;
    let preludeStart = i;
    let braceIdx = -1;
    let semiIdx = -1;
    let strayCloseIdx = -1;
    let parenDepth = 0;

    while (i < len) {
      const ch = css[i];
      if (quote) {
        if (ch === "\\") { i += 2; continue; }
        if (ch === quote) quote = null;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; i++; continue; }
      if (ch === "(") { parenDepth++; i++; continue; }
      if (ch === ")") { parenDepth = Math.max(0, parenDepth - 1); i++; continue; }
      if (parenDepth === 0 && ch === "{") { braceIdx = i; break; }
      if (parenDepth === 0 && ch === ";") { semiIdx = i; break; }
      if (parenDepth === 0 && ch === "}") { strayCloseIdx = i; break; }
      i++;
    }

    if (strayCloseIdx >= 0) {
      i = strayCloseIdx + 1;
      continue;
    }
    if (semiIdx >= 0 && (braceIdx < 0 || semiIdx < braceIdx)) {
      i = semiIdx + 1;
      continue;
    }
    if (braceIdx < 0 || quote !== null) break;

    const prelude = css.slice(preludeStart, braceIdx).trim();
    let depth = 1;
    const bodyStart = braceIdx + 1;
    i = bodyStart;
    quote = null;
    while (i < len && depth > 0) {
      const ch = css[i];
      if (quote) {
        if (ch === "\\") { i += 2; continue; }
        if (ch === quote) quote = null;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; i++; continue; }
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      i++;
    }
    // Reject truncated/unclosed blocks at EOF so malformed rules cannot swallow/escape outer wrappers
    if (depth !== 0 || quote !== null) break;
    const body = css.slice(bodyStart, i - 1);
    if (prelude) rules.push({ prelude, body });
  }
  return rules;
}

function parseDeclarations(block) {
  const decls = [];
  for (const raw of splitTopLevel(block, ";")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(":");
    if (colon <= 0) continue;
    const prop = trimmed.slice(0, colon).trim().toLowerCase();
    // Reject CSS backslash escapes in property names (e.g. p\6f sition)
    if (!/^[a-z0-9-]+$/.test(prop)) continue;
    const rawVal = trimmed.slice(colon + 1).trim();
    // Reject backslash escapes in values that could smuggle !\69 mportant or \75 rl(
    if (rawVal.includes("\\")) continue;
    if (!hasBalancedDelimiters(rawVal)) continue;
    // Strip ALL !important from author declarations so unlayered Folio guardrails win cleanly
    const val = rawVal.replace(/!\s*important\b/gi, "").trim();
    if (prop && val) decls.push({ prop, val });
  }
  return decls;
}

function normalizeFontFamilyName(raw) {
  return String(raw || "").trim().replace(/^['"]+|['"]+$/g, "").trim();
}

function toScopedFontName(bookToken, rawName, uniqueIdx) {
  const safeSlug = rawName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 20) || "font";
  return `epub-f-${bookToken}-${uniqueIdx}-${safeSlug}`;
}

export function rewriteUrlsInValue(value, baseDir, bookToken, allowImages = true) {
  if (/image-set\s*\(/i.test(value)) return "none";
  return value.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]+))\s*\)/gi, (_, g1, g2, g3) => {
    const rawUrl = (g1 ?? g2 ?? g3 ?? "").trim();
    if (!rawUrl) return "none";
    if (rawUrl.startsWith("#")) {
      return `url(#${toEpubDomId(rawUrl.slice(1))})`;
    }
    if (/^(?:https?:|javascript:|vbscript:|file:|\/\/)/i.test(rawUrl)) return "none";
    if (/^data:/i.test(rawUrl)) {
      if (allowImages && /^data:image\/(?!svg\+xml)/i.test(rawUrl)) return `url("${rawUrl}")`;
      return "none";
    }
    const resolved = resolveArchiveHref(baseDir, rawUrl);
    if (!resolved) return "none";
    const proxyUrl = buildEpubResourceUrl(bookToken, resolved);
    return proxyUrl ? `url("${proxyUrl}")` : "none";
  });
}

function sanitizeFontFaceRule(body, baseDir, bookToken, fontMap) {
  const decls = parseDeclarations(body);
  let familyName = "";
  let srcVal = "";
  const kept = [];

  for (const { prop, val } of decls) {
    if (prop === "font-family") {
      familyName = normalizeFontFamilyName(val);
    } else if (prop === "src") {
      srcVal = val;
    } else if (prop === "font-weight" && SAFE_FONT_WEIGHT_RE.test(val.toLowerCase())) {
      kept.push(`font-weight: ${val}`);
    } else if (prop === "font-style" && SAFE_FONT_STYLE_RE.test(val.toLowerCase())) {
      kept.push(`font-style: ${val}`);
    } else if (prop === "font-stretch" && SAFE_FONT_STRETCH_RE.test(val.toLowerCase())) {
      kept.push(`font-stretch: ${val}`);
    } else if (prop === "unicode-range" && SAFE_UNICODE_RANGE_RE.test(val)) {
      kept.push(`unicode-range: ${val}`);
    }
  }

  if (!familyName || !srcVal) return null;

  const validSources = [];
  for (const part of splitTopLevel(srcVal, ",")) {
    const trimmed = part.trim();
    if (!trimmed || /^local\(/i.test(trimmed)) continue;
    const urlMatch = trimmed.match(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]+))\s*\)/i);
    if (!urlMatch) continue;
    const rawUrl = (urlMatch[1] ?? urlMatch[2] ?? urlMatch[3] ?? "").trim();
    if (/^(?:https?:|data:|javascript:|vbscript:|file:|\/\/)/i.test(rawUrl)) continue;
    const resolved = resolveArchiveHref(baseDir, rawUrl);
    if (!resolved) continue;
    const proxyUrl = buildEpubResourceUrl(bookToken, resolved);
    if (!proxyUrl) continue;
    const formatMatch = trimmed.match(/format\([^)]*\)/i);
    if (formatMatch && SAFE_FORMAT_RE.test(formatMatch[0])) {
      validSources.push(`url("${proxyUrl}") ${formatMatch[0]}`);
    } else {
      validSources.push(`url("${proxyUrl}")`);
    }
  }

  if (validSources.length === 0) return null;

  const key = familyName.toLowerCase();
  let scopedName = fontMap.get(key);
  if (!scopedName) {
    scopedName = toScopedFontName(bookToken, familyName, fontMap.size);
    fontMap.set(key, scopedName);
  }

  return `@font-face { font-family: "${scopedName}"; src: ${validSources.join(", ")}; font-display: swap; ${kept.join("; ")}${kept.length ? ";" : ""} }`;
}

function rewriteSelector(selector) {
  const trimmed = selector.trim();
  if (!trimmed || !hasBalancedDelimiters(trimmed) || trimmed.includes("\\")) return null;

  let next = trimmed.replace(/#([a-zA-Z_][a-zA-Z0-9_-]*)/g, (_, id) =>
    id.startsWith("epub-id-") ? `#${id}` : `#epub-id-${id}`
  );
  next = next.replace(/(^|[\s>+~,(])(?::root|html|body)(?=$|[\s>+~,.#[:)])/gi, "$1:scope");
  next = next.replace(/:scope\s*(?:>\s*)?:scope\b/g, ":scope");
  return next.trim();
}

function classifySelector(rewrittenSelector, bodyClassSet) {
  const s = rewrittenSelector.trim();
  const isRoot = /^:scope(?:\.[a-zA-Z0-9_-]+|\[[^\]]+\])*$/i.test(s) ||
    (bodyClassSet.size > 0 && /^\.([a-zA-Z0-9_-]+)$/.test(s) && bodyClassSet.has(s.slice(1)));
  const isBareProse = /^(?::scope\s*>?\s*)?(?:p|div|li|span|section|article|blockquote)(?:\s+(?:p|div|li|span))?$/i.test(s);
  const isTable = /(?:^|[\s>+~,(])(?:table|thead|tbody|tfoot|tr|td|th)\b/i.test(s);
  const isDisplayLhClass = /\.(?:lh|lh1|lh2|tilh|tbox|title\d?|i-zhong|i-line|s-hr\d?)\b/i.test(s);
  return { isRoot, isBareProse, isTable, isDisplayLhClass };
}

function clampNegativeHorizontalMargin(prop, val) {
  if (prop === "margin-left" || prop === "margin-right" || prop === "margin-inline" || prop === "margin-inline-start" || prop === "margin-inline-end") {
    return val.trim().startsWith("-") ? "0" : val;
  }
  if (prop === "margin") {
    const tokens = val.trim().split(/\s+/);
    if (tokens.length === 2) {
      const horiz = tokens[1].startsWith("-") ? "0" : tokens[1];
      return `${tokens[0]} ${horiz}`;
    }
    if (tokens.length === 3) {
      const horiz = tokens[1].startsWith("-") ? "0" : tokens[1];
      return `${tokens[0]} ${horiz} ${tokens[2]}`;
    }
    if (tokens.length === 4) {
      const right = tokens[1].startsWith("-") ? "0" : tokens[1];
      const left = tokens[3].startsWith("-") ? "0" : tokens[3];
      return `${tokens[0]} ${right} ${tokens[2]} ${left}`;
    }
  }
  return val;
}

function sanitizeFontFamilyValue(val, fontMap) {
  const families = splitTopLevel(val, ",").map(f => f.trim()).filter(Boolean);
  const mapped = [];
  let hasPurposefulFont = false;

  for (const rawFamily of families) {
    const unquoted = normalizeFontFamilyName(rawFamily);
    const lower = unquoted.toLowerCase();
    if (!unquoted) continue;

    if (DUOKAN_FONT_MAP.has(lower)) {
      mapped.push(DUOKAN_FONT_MAP.get(lower));
      hasPurposefulFont = true;
      continue;
    }
    if (fontMap.has(lower)) {
      mapped.push(`"${fontMap.get(lower)}"`);
      hasPurposefulFont = true;
      continue;
    }
    if (lower === "monospace" || /\b(?:mono|consolas|courier|menlo|fira code|cascadia)\b/i.test(lower)) {
      mapped.push("var(--mono)");
      hasPurposefulFont = true;
    }
  }

  // Only keep font-family if it maps to a valid embedded @font-face, Duokan virtual font, or monospace;
  // generic system fonts ("SimSun", "Times New Roman", "Arial") yield to Folio Aa body font!
  if (!hasPurposefulFont || mapped.length === 0) return null;
  mapped.push("var(--reading-font)");
  return mapped.join(", ");
}

function normalizeFontSizeValue(val, isBareProse) {
  const trimmed = val.trim().toLowerCase();
  // Preserve relative em / % untouched (e.g. 10.8em, 0.35em, 0.3em, 2.8em)
  if (/^[0-9.]+(?:em|%)$/.test(trimmed)) return val;

  // Convert rem -> em so Folio --reading-size scales proportionally (root html stays 16px)
  const rem = trimmed.match(/^([0-9.]+)rem$/);
  if (rem) {
    const num = Number(rem[1]);
    if (isBareProse && num >= 0.85 && num <= 1.15) return null;
    return `${num}em`;
  }

  // Convert absolute px / pt to relative em (against 16px / 12pt) so Aa slider always scales!
  const px = trimmed.match(/^([0-9.]+)px$/);
  if (px) {
    const n = Number(px[1]);
    if (isBareProse && n <= 18) return null; // drop tiny (<12px) & standard body px so Aa rules
    if (n < 11) return "0.75em";
    return `${Number((n / 16).toFixed(3))}em`;
  }
  const pt = trimmed.match(/^([0-9.]+)pt$/);
  if (pt) {
    const n = Number(pt[1]);
    if (isBareProse && n <= 13.5) return null;
    if (n < 8.5) return "0.75em";
    return `${Number((n / 12).toFixed(3))}em`;
  }

  // Drop keyword body sizes on prose ("medium", "small")
  if (isBareProse && /^(?:medium|small|x-small|xx-small|initial|unset)$/.test(trimmed)) return null;
  return val;
}

function isUnsafeLineHeight(val, allowTightDisplay) {
  const trimmed = val.trim().toLowerCase();
  // Absolute px/pt line-height collides when Aa font-size increases -> always drop
  if (/^[0-9.]+(?:px|pt)$/.test(trimmed)) return true;
  if (allowTightDisplay) return false;

  const num = trimmed.match(/^([0-9.]+)$/);
  if (num && Number(num[1]) < 1.65) return true;
  const pct = trimmed.match(/^([0-9.]+)%$/);
  if (pct && Number(pct[1]) < 165) return true;
  const em = trimmed.match(/^([0-9.]+)r?em$/);
  if (em && Number(em[1]) < 1.65) return true;
  return false;
}

function sanitizeDeclarations(decls, selectorInfo, baseDir, bookToken, fontMap, isFixedLayout) {
  const out = [];
  for (const { prop, val } of decls) {
    if (DROPPED_PROPERTIES.has(prop)) continue;
    if (selectorInfo.isRoot && ROOT_DROPPED_PROPERTIES.has(prop)) continue;
    if (/expression\s*\(|javascript:|vbscript:|image-set\s*\(/i.test(val)) continue;

    // Neutralize fixed/sticky everywhere, and absolute + offsets in FXL chapters
    if (prop === "position") {
      if (/^(?:fixed|sticky)$/i.test(val)) continue;
      if (isFixedLayout && /^absolute$/i.test(val)) continue;
    }
    if (isFixedLayout && (prop === "top" || prop === "left" || prop === "right" || prop === "bottom")) {
      continue;
    }

    // Clamp viewport units & fixed min-width on non-table elements (Gate 2)
    if (prop === "min-width" && !selectorInfo.isTable) continue;
    if ((prop === "width" || prop === "max-width") && /vw\b/i.test(val)) {
      out.push(`${prop}: 100%`);
      continue;
    }
    if ((prop === "height" || prop === "min-height") && /vh\b/i.test(val)) continue;

    // Drop shorthand `font` so it cannot bypass font-family / font-size / line-height governance
    if (prop === "font") continue;

    // Tiered font policy: root & bare prose font-family ALWAYS belongs to Folio Aa
    if (prop === "font-family") {
      if (selectorInfo.isRoot || selectorInfo.isBareProse) continue;
      const rewrittenFamily = sanitizeFontFamilyValue(val, fontMap);
      if (rewrittenFamily) out.push(`font-family: ${rewrittenFamily}`);
      continue;
    }

    // Preserve relative em/% (10.8em / 0.35em); normalize absolute px/pt/rem so Folio Aa slider scales 100%
    if (prop === "font-size") {
      const normalized = normalizeFontSizeValue(val, selectorInfo.isBareProse);
      if (normalized) out.push(`font-size: ${normalized}`);
      continue;
    }

    // Protect prose line-height floor >= 1.65 & drop fixed px/pt line-height; keep explicit display classes (.lh/.tilh)
    if (prop === "line-height") {
      if (isUnsafeLineHeight(val, selectorInfo.isDisplayLhClass)) continue;
      out.push(`line-height: ${val}`);
      continue;
    }

    let cleanVal = clampNegativeHorizontalMargin(prop, val);
    if (/url\(/i.test(cleanVal)) {
      cleanVal = rewriteUrlsInValue(cleanVal, baseDir, bookToken, true);
    }

    out.push(`${prop}: ${cleanVal}`);
  }
  return out;
}

/**
 * Sanitizes an element's inline `style="..."` attribute with the exact same security,
 * tiered-font, Aa-scalability, and URL-rewriting rules as external stylesheets.
 */
export function sanitizeInlineStyle(rawStyle, options = {}) {
  if (!rawStyle) return "";
  const {
    baseDir = "",
    bookToken = "",
    fontMap = new Map(),
    isFixedLayout = false,
    tagName = "",
    className = ""
  } = options;

  const stripped = stripCssComments(String(rawStyle));
  const decls = parseDeclarations(stripped);
  if (decls.length === 0) return "";

  const lowerTag = String(tagName || "").toLowerCase();
  const isBareProse = (lowerTag === "p" || lowerTag === "div" || lowerTag === "li" || lowerTag === "span") && !className;
  const isTable = lowerTag === "table" || lowerTag === "td" || lowerTag === "th" || lowerTag === "tr";
  const isDisplayLhClass = /\b(?:lh|lh1|lh2|tilh|tbox|title\d?|i-zhong|i-line|s-hr\d?)\b/i.test(className || "");

  const clean = sanitizeDeclarations(
    decls,
    { isRoot: false, isBareProse, isTable, isDisplayLhClass },
    baseDir,
    bookToken,
    fontMap,
    isFixedLayout
  );
  return clean.join("; ");
}

function sanitizeRuleList(css, baseDir, bookToken, fontMap, bodyClassSet, isFixedLayout) {
  const scopedRules = [];
  for (const { prelude, body } of parseCssBlocks(css)) {
    const lowerPrelude = prelude.toLowerCase();

    if (lowerPrelude === "@font-face") continue;

    if (lowerPrelude.startsWith("@media") || lowerPrelude.startsWith("@supports")) {
      // Strictly validate prelude to prevent } breakout escaping @scope/@layer
      if (!hasBalancedDelimiters(prelude) || prelude.includes("\\")) continue;
      if (lowerPrelude.startsWith("@media") && /\bprint\b/i.test(lowerPrelude) && !/\bscreen\b/i.test(lowerPrelude)) {
        continue;
      }
      const inner = sanitizeRuleList(body, baseDir, bookToken, fontMap, bodyClassSet, isFixedLayout);
      if (inner.length > 0) {
        scopedRules.push(`${prelude} {\n${inner.join("\n")}\n}`);
      }
      continue;
    }

    if (lowerPrelude.startsWith("@")) continue;

    const rawSelectors = splitTopLevel(prelude, ",");
    const decls = parseDeclarations(body);
    if (decls.length === 0) continue;

    const groups = new Map();
    for (const rawSel of rawSelectors) {
      const rewritten = rewriteSelector(rawSel);
      if (!rewritten) continue;
      const info = classifySelector(rewritten, bodyClassSet);
      const key = `${info.isRoot ? 1 : 0}${info.isBareProse ? 1 : 0}${info.isTable ? 1 : 0}${info.isDisplayLhClass ? 1 : 0}`;
      if (!groups.has(key)) groups.set(key, { info, selectors: [] });
      groups.get(key).selectors.push(rewritten);
    }

    for (const { info, selectors } of groups.values()) {
      const cleanDecls = sanitizeDeclarations(decls, info, baseDir, bookToken, fontMap, isFixedLayout);
      if (cleanDecls.length > 0) {
        scopedRules.push(`${selectors.join(", ")} { ${cleanDecls.join("; ")}; }`);
      }
    }
  }
  return scopedRules;
}

export function buildChapterStylesheet(stylesheets = [], inlineStyles = [], options = {}) {
  const { bookToken = "", chapterBaseDir = "", bodyClasses = [], isFixedLayout = false } = options;
  const fontMap = new Map();
  const fontFaceRules = [];
  const allScopedRules = [];
  const bodyClassSet = new Set(bodyClasses || []);

  const sources = [];
  for (const sheet of stylesheets || []) {
    if (sheet?.css) sources.push({ css: stripCssComments(sheet.css), baseDir: sheet.baseDir ?? "" });
  }
  for (const rawInline of inlineStyles || []) {
    if (rawInline) sources.push({ css: stripCssComments(rawInline), baseDir: chapterBaseDir });
  }

  // Pass 1: Collect all @font-face rules with unique book-scoped family names
  for (const src of sources) {
    for (const { prelude, body } of parseCssBlocks(src.css)) {
      if (prelude.toLowerCase() === "@font-face") {
        const ff = sanitizeFontFaceRule(body, src.baseDir, bookToken, fontMap);
        if (ff) fontFaceRules.push(ff);
      }
    }
  }

  // Pass 2: Sanitize all style rules using the complete fontMap
  for (const src of sources) {
    const rules = sanitizeRuleList(src.css, src.baseDir, bookToken, fontMap, bodyClassSet, isFixedLayout);
    allScopedRules.push(...rules);
  }

  const chunks = [];
  if (fontFaceRules.length > 0) chunks.push(fontFaceRules.join("\n"));
  if (allScopedRules.length > 0) {
    chunks.push(`@layer epub-author {\n  @scope (#article.epub-root) {\n    ${allScopedRules.join("\n    ")}\n  }\n}`);
  }

  return {
    cssText: chunks.join("\n\n"),
    fontMap,
    fontFaceCount: fontFaceRules.length
  };
}
