/**
 * Post-Render Computed Contrast Guard (WCAG 2.1 AA >= 4.5:1 normal, >= 3.0:1 large text).
 * - O(N) cached effective-background lookup & batched read-then-write (zero layout thrashing).
 * - Preserves self-consistent high-contrast author boxes (e.g. .tbox #FFF on #372F2C = 13.2:1).
 * - Lossless Dark <-> Light reversibility (saves & restores original inline overrides).
 */

const LIGHT_FALLBACK_BG = { r: 252, g: 252, b: 253, a: 1 };
const DARK_FALLBACK_BG = { r: 24, g: 26, b: 31, a: 1 };
const WHITE = { r: 255, g: 255, b: 255, a: 1 };
const DARK_INK = { r: 31, g: 35, b: 41, a: 1 };

export function parseCssColor(input) {
  if (!input || typeof input !== "string") return null;
  const s = input.trim().toLowerCase();
  if (!s || s === "transparent" || s === "none") return { r: 0, g: 0, b: 0, a: 0 };

  const rgbMatch = s.match(/^rgba?\(\s*([0-9.]+)(%?)\s*[,\s]\s*([0-9.]+)(%?)\s*[,\s]\s*([0-9.]+)(%?)(?:\s*[,/]\s*([0-9.]+)(%?))?\s*\)$/);
  if (rgbMatch) {
    const r = rgbMatch[2] ? (Number(rgbMatch[1]) / 100) * 255 : Number(rgbMatch[1]);
    const g = rgbMatch[4] ? (Number(rgbMatch[3]) / 100) * 255 : Number(rgbMatch[3]);
    const b = rgbMatch[6] ? (Number(rgbMatch[5]) / 100) * 255 : Number(rgbMatch[5]);
    let a = 1;
    if (rgbMatch[7] !== undefined) a = rgbMatch[8] ? Number(rgbMatch[7]) / 100 : Number(rgbMatch[7]);
    return { r: clamp255(r), g: clamp255(g), b: clamp255(b), a: clamp01(a) };
  }

  const srgbMatch = s.match(/^color\(\s*srgb\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)(?:\s*\/\s*([0-9.]+)(%?))?\s*\)$/);
  if (srgbMatch) {
    let a = 1;
    if (srgbMatch[4] !== undefined) a = srgbMatch[5] ? Number(srgbMatch[4]) / 100 : Number(srgbMatch[4]);
    return {
      r: clamp255(Number(srgbMatch[1]) * 255),
      g: clamp255(Number(srgbMatch[2]) * 255),
      b: clamp255(Number(srgbMatch[3]) * 255),
      a: clamp01(a)
    };
  }

  if (s.startsWith("#")) {
    const hex = s.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
      if (!Number.isNaN(r + g + b + a)) return { r, g, b, a };
    } else if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      if (!Number.isNaN(r + g + b + a)) return { r, g, b, a };
    }
  }
  return null;
}

function clamp255(v) { return Math.min(255, Math.max(0, Math.round(v))); }
function clamp01(v) { return Math.min(1, Math.max(0, v)); }

export function compositeOver(fg, bg) {
  const a = clamp01(fg.a ?? 1);
  if (a >= 0.999) return { r: fg.r, g: fg.g, b: fg.b, a: 1 };
  if (a <= 0.001) return { r: bg.r, g: bg.g, b: bg.b, a: 1 };
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1
  };
}

export function relativeLuminance(rgb) {
  const channel = v => {
    const s = Math.min(1, Math.max(0, v / 255));
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b);
}

export function contrastRatio(c1, c2) {
  const l1 = relativeLuminance(c1);
  const l2 = relativeLuminance(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function isSameRgb(a, b) {
  return Math.abs(a.r - b.r) <= 3 && Math.abs(a.g - b.g) <= 3 && Math.abs(a.b - b.b) <= 3;
}

function hasDirectText(el) {
  for (const child of el.childNodes) {
    if (child.nodeType === 3 && child.textContent && /\S/.test(child.textContent)) return true;
  }
  return false;
}

function getCanvasBackground(dark) {
  try {
    const raw = getComputedStyle(document.documentElement).getPropertyValue("--canvas-bg").trim();
    const parsed = parseCssColor(raw);
    if (parsed && parsed.a > 0.5) return parsed;
  } catch {
  }
  return dark ? DARK_FALLBACK_BG : LIGHT_FALLBACK_BG;
}

function isFolioOwnedBorderElement(el) {
  return el.classList.contains("epub-data-table-wrap") ||
    el.classList.contains("epub-data-table") ||
    el.classList.contains("epub-generated-cover") ||
    Boolean(el.closest?.("table.epub-data-table"));
}

function resetPreviousGuardOverrides(root) {
  for (const el of root.querySelectorAll("[data-folio-cg]")) {
    const flags = (el.getAttribute("data-folio-cg") || "").split(" ").filter(Boolean);
    for (const flag of flags) {
      const origAttr = `data-folio-cg-orig-${flag}`;
      const orig = el.getAttribute(origAttr);
      if (flag === "color") {
        if (orig !== null) el.style.color = orig;
        else el.style.removeProperty("color");
      } else if (flag === "emphasis") {
        if (orig !== null) {
          el.style.textEmphasisColor = orig;
          el.style.webkitTextEmphasisColor = orig;
        } else {
          el.style.removeProperty("text-emphasis-color");
          el.style.removeProperty("-webkit-text-emphasis-color");
        }
      } else if (flag.startsWith("border-")) {
        const cssProp = `${flag}-color`;
        if (orig !== null) el.style.setProperty(cssProp, orig);
        else el.style.removeProperty(cssProp);
      }
      el.removeAttribute(origAttr);
    }
    el.removeAttribute("data-folio-cg");
  }
}

function addGuardFlag(el, flag, origValue) {
  if (origValue) el.setAttribute(`data-folio-cg-orig-${flag}`, origValue);
  const existing = el.getAttribute("data-folio-cg");
  if (!existing) el.setAttribute("data-folio-cg", flag);
  else if (!existing.split(" ").includes(flag)) el.setAttribute("data-folio-cg", `${existing} ${flag}`);
}

function computeEffectiveBackground(el, root, paperBg, bgCache) {
  if (bgCache.has(el)) return bgCache.get(el);

  const chain = [];
  let cur = el;
  let base = { rgb: paperBg, hasCustomBox: false };

  // Stop ancestor walk immediately at the first cached ancestor (strict O(N) amortized)
  while (cur && cur !== root && root.contains(cur)) {
    if (bgCache.has(cur)) {
      base = bgCache.get(cur);
      break;
    }
    chain.push(cur);
    cur = cur.parentElement;
  }

  let effective = base.rgb;
  let hasCustomBox = base.hasCustomBox;
  for (let i = chain.length - 1; i >= 0; i--) {
    const node = chain[i];
    const bg = parseCssColor(getComputedStyle(node).backgroundColor);
    if (bg && bg.a > 0.05) {
      effective = compositeOver(bg, effective);
      if (!isSameRgb(effective, paperBg)) hasCustomBox = true;
    }
    bgCache.set(node, { rgb: effective, hasCustomBox });
  }

  return bgCache.get(el) || base;
}

export function runContrastGuard(root, dark = false) {
  const start = typeof performance !== "undefined" ? performance.now() : Date.now();
  if (!root || typeof getComputedStyle !== "function") {
    return { checked: 0, fixedText: 0, fixedBorders: 0, fixedEmphasis: 0, elapsedMs: 0 };
  }

  resetPreviousGuardOverrides(root);
  const paperBg = getCanvasBackground(dark);
  const bgCache = new WeakMap();

  // Pass 1: Pure READ pass (zero DOM style writes -> zero layout thrashing)
  const mutations = [];
  let checked = 0;
  let fixedText = 0;
  let fixedBorders = 0;
  let fixedEmphasis = 0;

  const skipTags = new Set(["IMG", "BR", "SVG", "MATH", "COL", "COLGROUP"]);
  const elements = root.querySelectorAll("*");

  for (const el of elements) {
    if (skipTags.has(el.tagName)) continue;
    if (el.namespaceURI && el.namespaceURI !== "http://www.w3.org/1999/xhtml") continue;

    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") continue;

    const { rgb: effBg, hasCustomBox } = computeEffectiveBackground(el, root, paperBg, bgCache);
    checked++;

    // 1. Text & list-marker contrast (WCAG AA: 4.5:1 normal, 3.0:1 large text)
    if (hasDirectText(el) || el.tagName === "LI") {
      const fg = parseCssColor(style.color);
      if (fg) {
        const effFg = compositeOver(fg, effBg);
        const fontSize = parseFloat(style.fontSize) || 17;
        const fontWeight = parseInt(style.fontWeight, 10) || 400;
        const isLarge = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
        const threshold = isLarge ? 3.0 : 4.5;

        if (contrastRatio(effFg, effBg) < threshold) {
          const nextColor = !hasCustomBox
            ? "var(--ink)"
            : (contrastRatio(WHITE, effBg) >= contrastRatio(DARK_INK, effBg) ? "#ffffff" : "#1f2329");
          mutations.push({ el, kind: "color", value: nextColor });
          fixedText++;
        }
      }
    }

    // 2. Opaque low-contrast author borders (exempt Folio-owned hairline chrome like --rule-strong)
    if (!isFolioOwnedBorderElement(el)) {
      const parentBg = el.parentElement && root.contains(el.parentElement)
        ? computeEffectiveBackground(el.parentElement, root, paperBg, bgCache).rgb
        : paperBg;

      for (const side of ["Top", "Right", "Bottom", "Left"]) {
        const bStyle = style[`border${side}Style`];
        const bWidth = parseFloat(style[`border${side}Width`]) || 0;
        if (bStyle && bStyle !== "none" && bStyle !== "hidden" && bWidth > 0) {
          const bColor = parseCssColor(style[`border${side}Color`]);
          // Rescue opaque author borders that disappear on current paper (e.g. #000 on dark #181a1f = 1.14:1)
          if (bColor && bColor.a >= 0.5 && contrastRatio(compositeOver(bColor, parentBg), parentBg) < 1.8) {
            mutations.push({ el, kind: "border", side, value: "var(--muted)" });
            fixedBorders++;
          }
        }
      }
    }

    // 3. Text-emphasis contrast (e.g. .emp { text-emphasis: circle #000 } in dark mode)
    const empStyle = style.textEmphasisStyle || style.webkitTextEmphasisStyle;
    if (empStyle && empStyle !== "none") {
      const empColor = parseCssColor(style.textEmphasisColor || style.webkitTextEmphasisColor);
      if (empColor && contrastRatio(compositeOver(empColor, effBg), effBg) < 4.5) {
        mutations.push({ el, kind: "emphasis", value: "currentColor" });
        fixedEmphasis++;
      }
    }
  }

  // Pass 2: Batched WRITE pass
  for (const m of mutations) {
    if (m.kind === "color") {
      const orig = m.el.style.color || "";
      m.el.style.color = m.value;
      addGuardFlag(m.el, "color", orig);
    } else if (m.kind === "border") {
      const flag = `border-${m.side.toLowerCase()}`;
      const cssProp = `${flag}-color`;
      const orig = m.el.style.getPropertyValue(cssProp) || "";
      m.el.style[`border${m.side}Color`] = m.value;
      addGuardFlag(m.el, flag, orig);
    } else if (m.kind === "emphasis") {
      const orig = m.el.style.textEmphasisColor || m.el.style.webkitTextEmphasisColor || "";
      m.el.style.textEmphasisColor = m.value;
      m.el.style.webkitTextEmphasisColor = m.value;
      addGuardFlag(m.el, "emphasis", orig);
    }
  }

  const elapsedMs = (typeof performance !== "undefined" ? performance.now() : Date.now()) - start;
  return { checked, fixedText, fixedBorders, fixedEmphasis, elapsedMs };
}
