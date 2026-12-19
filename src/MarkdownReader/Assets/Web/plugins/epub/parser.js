import { rewriteUrlsInValue, sanitizeInlineStyle } from "./css-sanitizer.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const MATH_NS = "http://www.w3.org/1998/Math/MathML";
const XLINK_NS = "http://www.w3.org/1999/xlink";

const NAMED_ENTITIES = {
  nbsp: "&#160;", copy: "&#169;", reg: "&#174;", trade: "&#8482;",
  mdash: "&#8212;", ndash: "&#8211;", hellip: "&#8230;",
  lsquo: "&#8216;", rsquo: "&#8217;", ldquo: "&#8220;", rdquo: "&#8221;",
  laquo: "&#171;", raquo: "&#187;", bull: "&#8226;", middot: "&#183;",
  sect: "&#167;", para: "&#182;", dagger: "&#8224;", Dagger: "&#8225;",
  deg: "&#176;", plusmn: "&#177;", times: "&#215;", divide: "&#247;",
  minus: "&#8722;", prime: "&#8242;", Prime: "&#8243;",
  larr: "&#8592;", uarr: "&#8593;", rarr: "&#8594;", darr: "&#8595;",
  harr: "&#8596;", ensp: "&#8194;", emsp: "&#8195;", thinsp: "&#8201;",
  zwnj: "&#8204;", zwj: "&#8205;", shy: "&#173;", euro: "&#8364;",
  pound: "&#163;", yen: "&#165;", cent: "&#162;",
  frac12: "&#189;", frac14: "&#188;", frac34: "&#190;"
};

const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"
]);

const STRIP_WITH_SUBTREE = new Set([
  "script", "style", "iframe", "object", "embed", "applet", "form", "input", "button",
  "textarea", "select", "option", "optgroup", "meta", "link", "base", "noscript",
  "template", "canvas", "foreignobject", "audio", "video", "source", "track"
]);

const HTML_ALLOWED_TAGS = new Set([
  "a", "abbr", "address", "article", "aside", "b", "bdi", "bdo", "blockquote", "br",
  "caption", "cite", "code", "col", "colgroup", "data", "dd", "del", "details", "dfn",
  "div", "dl", "dt", "em", "figcaption", "figure", "footer", "h1", "h2", "h3", "h4",
  "h5", "h6", "header", "hgroup", "hr", "i", "img", "ins", "kbd", "li", "main", "mark",
  "nav", "ol", "p", "pre", "q", "rb", "rp", "rt", "rtc", "ruby", "s", "samp", "section",
  "small", "span", "strong", "sub", "summary", "sup", "table", "tbody", "td", "tfoot",
  "th", "thead", "time", "tr", "u", "ul", "var", "wbr"
]);

const SVG_ALLOWED_TAGS = new Set([
  "svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
  "text", "tspan", "defs", "clippath", "mask", "lineargradient", "radialgradient",
  "stop", "title", "desc", "image", "use", "symbol", "pattern"
]);

const MATH_ALLOWED_TAGS = new Set([
  "math", "mi", "mn", "mo", "ms", "mtext", "mspace", "mrow", "mfrac", "msqrt", "mroot",
  "mstyle", "merror", "mpadded", "mphantom", "msub", "msup", "msubsup", "munder", "mover",
  "munderover", "mmultiscripts", "mprescripts", "none", "mtable", "mtr", "mtd", "semantics",
  "annotation", "menclose"
]);

const GLOBAL_ALLOWED_ATTRS = new Set([
  "class", "style", "title", "lang", "xml:lang", "dir", "role", "aria-label",
  "aria-labelledby", "aria-describedby", "aria-hidden", "colspan", "rowspan",
  "headers", "scope", "span", "start", "reversed", "value", "type", "alt",
  "width", "height", "align", "valign", "datetime", "open", "cite"
]);

const SVG_ALLOWED_ATTRS = new Set([
  "viewbox", "preserveaspectratio", "width", "height", "x", "y", "x1", "y1", "x2", "y2",
  "cx", "cy", "r", "rx", "ry", "d", "points", "fill", "fill-opacity", "fill-rule",
  "stroke", "stroke-width", "stroke-opacity", "stroke-linecap", "stroke-linejoin",
  "stroke-dasharray", "stroke-dashoffset", "opacity", "transform", "font-family",
  "font-size", "font-weight", "font-style", "text-anchor", "dominant-baseline",
  "offset", "stop-color", "stop-opacity", "gradientunits", "gradienttransform",
  "clip-path", "mask", "class", "style"
]);

const SVG_URL_REF_ATTRS = new Set(["fill", "stroke", "clip-path", "mask"]);

const MATH_ALLOWED_ATTRS = new Set([
  "display", "mathvariant", "mathsize", "mathcolor", "mathbackground", "dir",
  "stretchy", "symmetric", "maxsize", "minsize", "largeop", "movablelimits",
  "lspace", "rspace", "linethickness", "columnalign", "rowalign", "columnspacing",
  "rowspacing", "frame", "width", "height", "depth", "encoding", "class", "style"
]);

const SVG_CASE_SENSITIVE_ATTRS = new Map([
  ["viewbox", "viewBox"],
  ["preserveaspectratio", "preserveAspectRatio"],
  ["gradientunits", "gradientUnits"],
  ["gradienttransform", "gradientTransform"]
]);

const SVG_CASE_SENSITIVE_TAGS = new Map([
  ["clippath", "clipPath"],
  ["lineargradient", "linearGradient"],
  ["radialgradient", "radialGradient"]
]);

const DOCTYPE_WITH_SUBSET_RE = /<!DOCTYPE\s+[^[>]*(?:\[[\s\S]*?\])?\s*>/gi;

export function normalizeArchivePath(rawPath) {
  if (!rawPath || typeof rawPath !== "string") return null;
  let candidate = rawPath.trim();
  if (!candidate || candidate.includes("\0") || candidate.includes(":")) return null;
  candidate = candidate.replace(/\\/g, "/");
  if (candidate.startsWith("/")) return null;
  const stack = [];
  for (const segment of candidate.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return stack.length ? stack.join("/") : null;
}

export function resolveArchiveHref(baseDir, rawHref) {
  if (!rawHref || typeof rawHref !== "string") return null;
  let href = rawHref.trim();
  if (!href) return null;
  const hashIdx = href.indexOf("#");
  if (hashIdx >= 0) href = href.slice(0, hashIdx);
  const queryIdx = href.indexOf("?");
  if (queryIdx >= 0) href = href.slice(0, queryIdx);
  if (!href) return null;
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) return null;
  let decoded = href;
  try { decoded = decodeURIComponent(href); } catch {}
  if (decoded.startsWith("/")) return null;
  const combined = baseDir ? `${baseDir.replace(/\/+$/, "")}/${decoded}` : decoded;
  return normalizeArchivePath(combined);
}

export function splitInternalHref(baseDir, rawHref, currentChapterHref = "") {
  if (!rawHref || typeof rawHref !== "string") return { path: null, fragment: null };
  const trimmed = rawHref.trim();
  if (!trimmed || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(trimmed)) return { path: null, fragment: null };
  const hashIdx = trimmed.indexOf("#");
  const rawFrag = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : "";
  let fragment = rawFrag || null;
  if (fragment) {
    try { fragment = decodeURIComponent(fragment); } catch {}
  }
  const pathPart = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  if (!pathPart) {
    return { path: currentChapterHref || null, fragment };
  }
  const resolved = resolveArchiveHref(baseDir, pathPart);
  return { path: resolved, fragment };
}

export function buildEpubResourceUrl(bookToken, archivePath) {
  if (!bookToken || !archivePath) return null;
  const encoded = archivePath.split("/").map(seg => encodeURIComponent(seg)).join("/");
  return `https://epub.folio.local/${encodeURIComponent(bookToken)}/${encoded}`;
}

export function toEpubDomId(rawId) {
  if (!rawId) return "";
  const trimmed = String(rawId).trim();
  if (!trimmed) return "";
  return trimmed.startsWith("epub-id-") ? trimmed : `epub-id-${trimmed}`;
}

export function isExternalUrl(url) {
  return /^(?:https?:|mailto:)/i.test(String(url || "").trim());
}

function isDangerousUrl(url, allowDataImage = true) {
  const cleaned = String(url || "").replace(/[\u0000-\u0020]+/g, "").toLowerCase();
  if (cleaned.startsWith("javascript:") || cleaned.startsWith("vbscript:") || cleaned.startsWith("file:")) {
    return true;
  }
  if (cleaned.startsWith("data:")) {
    if (!allowDataImage) return true;
    return !cleaned.startsWith("data:image/") || cleaned.startsWith("data:image/svg+xml");
  }
  return false;
}

function isDataImageUrl(url) {
  const cleaned = String(url || "").trim().toLowerCase();
  return cleaned.startsWith("data:image/") && !cleaned.startsWith("data:image/svg+xml");
}

function preprocessXhtmlForXml(html) {
  let text = String(html || "").replace(/^\uFEFF/, "");
  text = text.replace(DOCTYPE_WITH_SUBSET_RE, "");
  text = text.replace(/&([a-zA-Z][a-zA-Z0-9]{1,12});/g, (m, name) => NAMED_ENTITIES[name] || m);
  if (/<html\b/i.test(text)) {
    text = text.replace(/<html\b([^>]*)>/i, (_, attrs) => {
      let next = attrs;
      if (/\bepub:/i.test(text) && !/xmlns:epub\s*=/i.test(next)) {
        next += ' xmlns:epub="http://www.idpf.org/2007/ops"';
      }
      if (/\bxlink:/i.test(text) && !/xmlns:xlink\s*=/i.test(next)) {
        next += ' xmlns:xlink="http://www.w3.org/1999/xlink"';
      }
      if (!/\bxmlns\s*=/i.test(next)) {
        next += ' xmlns="http://www.w3.org/1999/xhtml"';
      }
      return `<html${next}>`;
    });
  }
  return text;
}

function expandSelfClosingNonVoidTags(html) {
  const withoutDoctype = String(html || "").replace(/^\uFEFF/, "").replace(DOCTYPE_WITH_SUBSET_RE, "");
  return withoutDoctype.replace(
    /<([a-zA-Z][a-zA-Z0-9:-]*)(\s[^<>]*?)?\s*\/>/g,
    (match, tag, attrs = "") => {
      const lower = tag.toLowerCase();
      if (VOID_TAGS.has(lower)) return match;
      return `<${tag}${attrs}></${tag}>`;
    }
  );
}

export function parseChapterDocument(rawHtml) {
  const parser = new DOMParser();
  const xmlCandidate = preprocessXhtmlForXml(rawHtml);
  try {
    const xmlDoc = parser.parseFromString(xmlCandidate, "application/xhtml+xml");
    const hasError = xmlDoc.getElementsByTagName("parsererror").length > 0 ||
      xmlDoc.documentElement?.localName === "parsererror";
    if (!hasError && xmlDoc.documentElement) {
      return { doc: xmlDoc, mode: "xhtml" };
    }
  } catch {
  }

  const expanded = expandSelfClosingNonVoidTags(rawHtml);
  const htmlDoc = parser.parseFromString(expanded, "text/html");
  return { doc: htmlDoc, mode: "html5" };
}

export function extractDocumentStylesAndBodyClasses(doc) {
  const inlineStyles = [];
  const styleNodes = doc.getElementsByTagName("style");
  for (let i = 0; i < styleNodes.length; i++) {
    const text = styleNodes[i].textContent?.trim();
    if (text) inlineStyles.push(text);
  }

  const body = doc.getElementsByTagName("body")[0] || doc.body || doc.documentElement;
  const bodyClasses = [];
  if (body?.getAttribute?.("class")) {
    for (const cls of body.getAttribute("class").split(/\s+/)) {
      if (cls && /^[a-zA-Z0-9_-]+$/.test(cls)) bodyClasses.push(cls);
    }
  }
  return { inlineStyles, bodyClasses };
}

function isBareWrapperDiv(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.localName.toLowerCase() !== "div") return false;
  if (!el.attributes || el.attributes.length === 0) return true;
  for (const attr of Array.from(el.attributes)) {
    const name = attr.name.toLowerCase();
    if (name === "xmlns" || name.startsWith("xmlns:")) continue;
    return false;
  }
  return true;
}

function isEmptyBreakParagraph(node) {
  if (!node || node.nodeType !== 1 || node.localName.toLowerCase() !== "p") return false;
  let hasBr = false;
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === 3) {
      if (child.textContent.replace(/[\s\u00A0\u3000]+/g, "").length > 0) return false;
    } else if (child.nodeType === 1) {
      if (child.localName.toLowerCase() === "br") hasBr = true;
      else return false;
    }
  }
  return hasBr || node.textContent.replace(/[\s\u00A0\u3000]+/g, "").length === 0;
}

const INLINE_IMAGE_PARENT_TAGS = new Set([
  "p", "a", "span", "sup", "sub", "em", "strong", "b", "i", "small", "ruby", "li", "td", "th", "dd", "dt", "blockquote"
]);

function isLikelyInlineSmallImage(sourceImg, parentTag) {
  const inTextContext = INLINE_IMAGE_PARENT_TAGS.has(parentTag);

  const hAttr = parseFloat(sourceImg.getAttribute?.("height") || "");
  const wAttr = parseFloat(sourceImg.getAttribute?.("width") || "");
  if ((Number.isFinite(hAttr) && hAttr > 0 && hAttr <= 28) || (Number.isFinite(wAttr) && wAttr > 0 && wAttr <= 28)) {
    return true;
  }

  const style = sourceImg.getAttribute?.("style") || "";
  const pxMatch = style.match(/\bheight\s*:\s*([0-9.]+)\s*px\b/i);
  if (pxMatch && Number(pxMatch[1]) <= 28) return true;
  const emMatch = style.match(/\bheight\s*:\s*([0-9.]+)\s*r?em\b/i);
  if (emMatch && Number(emMatch[1]) <= 2.2) return true;

  if (!inTextContext) return false;

  const cls = (sourceImg.getAttribute?.("class") || "").toLowerCase();
  if (/\b(?:footnote|duokan-footnote|inline|icon|emoji|gaiji|char|note)\b/.test(cls)) return true;

  const inlineParents = new Set(["a", "span", "sup", "sub", "em", "strong", "b", "i", "small", "ruby"]);
  if (inlineParents.has(parentTag)) {
    const src = (sourceImg.getAttribute?.("src") || "").toLowerCase();
    if (/note|icon|footnote|fn|star|bullet/.test(src)) return true;
  }
  return false;
}

function isDiagramImageSource(archivePath, srcUrl) {
  if (archivePath) {
    const lower = archivePath.toLowerCase();
    if (lower.endsWith(".svg") || lower.endsWith(".png")) return true;
  }
  if (srcUrl && /^data:image\/png/i.test(srcUrl)) return true;
  return false;
}

function isDataTable(tableEl) {
  if (tableEl.querySelector("thead, th, caption")) return true;

  const rows = Array.from(tableEl.querySelectorAll("tr"));
  if (rows.length < 3) return false;

  let maxCols = 0;
  let nonEmptyCells = 0;
  let totalChars = 0;
  for (const row of rows) {
    const cells = Array.from(row.children).filter(c => c.tagName === "TD" || c.tagName === "TH");
    maxCols = Math.max(maxCols, cells.length);
    for (const cell of cells) {
      const len = (cell.textContent || "").replace(/\s+/g, "").length;
      if (len > 0) {
        nonEmptyCells++;
        totalChars += len;
      }
    }
  }
  return maxCols >= 3 && nonEmptyCells >= rows.length * 2 && totalChars >= 40;
}

function findSingleSvgCoverImageHref(svgEl) {
  const images = [];
  const otherGraphicTags = new Set(["path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text"]);
  const walk = node => {
    for (const child of Array.from(node.children || [])) {
      const local = child.localName.toLowerCase();
      if (local === "image") images.push(child);
      else if (otherGraphicTags.has(local)) return false;
      else if (child.children?.length && !walk(child)) return false;
    }
    return true;
  };
  if (!walk(svgEl) || images.length !== 1) return null;
  const img = images[0];
  return img.getAttribute("href") || img.getAttributeNS?.(XLINK_NS, "href") || img.getAttribute("xlink:href") || null;
}

function sanitizeSvgPaintRef(val) {
  if (!val || !/url\(/i.test(val)) return val;
  return val.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]+))\s*\)/gi, (_, g1, g2, g3) => {
    const ref = (g1 ?? g2 ?? g3 ?? "").trim();
    if (ref.startsWith("#")) return `url(#${toEpubDomId(ref.slice(1))})`;
    return "none";
  });
}

export function sanitizeChapterHtml(rawHtmlOrDoc, options = {}) {
  const {
    bookToken = "",
    chapterBaseDir = "",
    chapterHref = "",
    resolveResources = true,
    fontMap = new Map(),
    isFixedLayout = false,
    parsedDoc = null
  } = options;

  let doc;
  let mode = "xhtml";
  if (parsedDoc) {
    doc = parsedDoc.doc;
    mode = parsedDoc.mode;
  } else {
    const parsed = parseChapterDocument(rawHtmlOrDoc);
    doc = parsed.doc;
    mode = parsed.mode;
  }

  const { inlineStyles, bodyClasses } = extractDocumentStylesAndBodyClasses(doc);
  const body = doc.getElementsByTagName("body")[0] || doc.body || doc.documentElement;

  const assignedDomIds = new Set();
  const fragment = document.createDocumentFragment();
  let imageCount = 0;
  let nonEmptyTextChars = 0;

  function sanitizeElement(source, currentNs, parentTag = "") {
    const rawLocal = (source.localName || source.tagName || "").toLowerCase();
    if (!rawLocal || STRIP_WITH_SUBTREE.has(rawLocal)) return null;
    if (rawLocal === "title" && currentNs !== SVG_NS) return null;

    let targetNs = currentNs;
    if (rawLocal === "svg") targetNs = SVG_NS;
    else if (rawLocal === "math") targetNs = MATH_NS;

    if (rawLocal === "svg") {
      const singleHref = findSingleSvgCoverImageHref(source);
      if (singleHref && resolveResources) {
        const resolved = resolveArchiveHref(chapterBaseDir, singleHref);
        const url = resolved ? buildEpubResourceUrl(bookToken, resolved) : (isDataImageUrl(singleHref) ? singleHref : null);
        if (url) {
          const figure = document.createElement("figure");
          figure.className = "epub-cover";
          const img = document.createElement("img");
          img.src = url;
          img.alt = source.getAttribute("aria-label") || "封面";
          img.decoding = "async";
          figure.append(img);
          imageCount++;
          return figure;
        }
      }
    }

    let outEl;
    if (targetNs === SVG_NS) {
      if (!SVG_ALLOWED_TAGS.has(rawLocal)) return null;
      const svgTag = SVG_CASE_SENSITIVE_TAGS.get(rawLocal) || rawLocal;
      outEl = document.createElementNS(SVG_NS, svgTag);
    } else if (targetNs === MATH_NS) {
      if (!MATH_ALLOWED_TAGS.has(rawLocal)) return null;
      outEl = document.createElementNS(MATH_NS, rawLocal);
    } else {
      if (!HTML_ALLOWED_TAGS.has(rawLocal)) {
        const innerFrag = document.createDocumentFragment();
        for (const child of Array.from(source.childNodes || [])) {
          const cleanChild = sanitizeNode(child, null, parentTag);
          if (cleanChild) innerFrag.append(cleanChild);
        }
        return innerFrag.childNodes.length ? innerFrag : null;
      }
      outEl = document.createElement(rawLocal);
    }

    const epubType = source.getAttribute?.("epub:type") ||
      source.getAttributeNS?.("http://www.idpf.org/2007/ops", "type");
    if (epubType) {
      outEl.setAttribute("data-epub-type", epubType.trim());
    }

    const rawId = source.getAttribute?.("id") || (rawLocal === "a" ? source.getAttribute?.("name") : null);
    if (rawId && rawId.trim()) {
      const originalId = rawId.trim();
      const prefixed = toEpubDomId(originalId);
      outEl.setAttribute("data-epub-id", originalId);
      if (!assignedDomIds.has(prefixed)) {
        assignedDomIds.add(prefixed);
        outEl.id = prefixed;
      }
    }

    const sourceClass = source.getAttribute?.("class") || "";

    for (const attr of Array.from(source.attributes || [])) {
      const rawName = attr.name;
      const lowerName = rawName.toLowerCase();
      const val = attr.value;

      if (lowerName.startsWith("on")) continue;
      if (lowerName === "id" || lowerName === "name" || lowerName === "xmlns" || lowerName.startsWith("xmlns:")) continue;
      if (lowerName === "epub:type" || (attr.localName === "type" && attr.prefix === "epub")) continue;

      if (lowerName === "style") {
        const cleanedStyle = targetNs === SVG_NS
          ? rewriteUrlsInValue(sanitizeInlineStyle(val, { baseDir: chapterBaseDir, bookToken, fontMap, isFixedLayout, tagName: rawLocal, className: sourceClass }), chapterBaseDir, bookToken, true)
          : sanitizeInlineStyle(val, { baseDir: chapterBaseDir, bookToken, fontMap, isFixedLayout, tagName: rawLocal, className: sourceClass });
        if (cleanedStyle) outEl.setAttribute("style", cleanedStyle);
        continue;
      }

      if (rawLocal === "a" && lowerName === "href") {
        // Reject ALL data:/javascript:/vbscript:/file: URLs on hyperlinks
        if (isDangerousUrl(val, false)) continue;
        const trimmedHref = val.trim();
        if (isExternalUrl(trimmedHref)) {
          outEl.setAttribute("href", trimmedHref);
          outEl.setAttribute("data-epub-external", "true");
        } else if (trimmedHref) {
          outEl.setAttribute("href", trimmedHref);
          outEl.setAttribute("data-epub-href", trimmedHref);
        }
        continue;
      }

      if (rawLocal === "img" && lowerName === "src") {
        if (isDangerousUrl(val, true)) continue;
        if (isDataImageUrl(val)) {
          outEl.setAttribute("src", val.trim());
        } else if (resolveResources) {
          const resolved = resolveArchiveHref(chapterBaseDir, val);
          const url = resolved ? buildEpubResourceUrl(bookToken, resolved) : null;
          if (url) {
            outEl.setAttribute("src", url);
            outEl.setAttribute("data-epub-src", resolved);
          }
        }
        outEl.setAttribute("decoding", "async");
        continue;
      }

      if (targetNs === SVG_NS && (rawLocal === "image" || rawLocal === "use") &&
          (lowerName === "href" || lowerName === "xlink:href")) {
        if (isDangerousUrl(val, true)) continue;
        const trimmed = val.trim();
        if (rawLocal === "use" && trimmed.startsWith("#")) {
          outEl.setAttribute("href", `#${toEpubDomId(trimmed.slice(1))}`);
        } else if (rawLocal === "image") {
          if (isDataImageUrl(trimmed)) {
            outEl.setAttribute("href", trimmed);
          } else if (resolveResources) {
            const resolved = resolveArchiveHref(chapterBaseDir, trimmed);
            const url = resolved ? buildEpubResourceUrl(bookToken, resolved) : null;
            if (url) outEl.setAttribute("href", url);
          }
        }
        continue;
      }

      if (targetNs === SVG_NS) {
        if (SVG_ALLOWED_ATTRS.has(lowerName)) {
          const properName = SVG_CASE_SENSITIVE_ATTRS.get(lowerName) || lowerName;
          const safeVal = SVG_URL_REF_ATTRS.has(lowerName) ? sanitizeSvgPaintRef(val) : val;
          outEl.setAttribute(properName, safeVal);
        }
      } else if (targetNs === MATH_NS) {
        if (MATH_ALLOWED_ATTRS.has(lowerName)) {
          outEl.setAttribute(lowerName, val);
        }
      } else if (GLOBAL_ALLOWED_ATTRS.has(lowerName)) {
        outEl.setAttribute(lowerName === "xml:lang" ? "lang" : lowerName, val);
      }
    }

    if (rawLocal === "img") {
      imageCount++;
      if (isLikelyInlineSmallImage(source, parentTag)) {
        outEl.classList.add("epub-inline-img");
      } else if (isDiagramImageSource(outEl.getAttribute("data-epub-src"), outEl.getAttribute("src"))) {
        outEl.classList.add("epub-diagram-surface");
      }
    } else if (rawLocal === "svg" && targetNs === SVG_NS) {
      outEl.classList.add("epub-svg-graphic", "epub-diagram-surface");
    }

    for (const child of Array.from(source.childNodes || [])) {
      const cleanChild = sanitizeNode(child, targetNs, rawLocal);
      if (cleanChild) outEl.append(cleanChild);
    }

    if (targetNs === null && rawLocal === "table") {
      if (isDataTable(outEl)) {
        outEl.classList.add("epub-data-table");
        const wrap = document.createElement("div");
        wrap.className = "table-scroll epub-data-table-wrap";
        wrap.append(outEl);
        return wrap;
      }
      outEl.classList.add("epub-layout-table");
    }

    if (targetNs === null && isEmptyBreakParagraph(outEl)) {
      const cls = outEl.getAttribute("class") || "";
      if (!cls.trim() && !outEl.getAttribute("style")) {
        outEl.className = "epub-scene-break";
        outEl.replaceChildren();
      }
    }

    return outEl;
  }

  function sanitizeNode(node, currentNs, parentTag = "") {
    if (!node) return null;
    if (node.nodeType === 3) {
      const text = node.textContent || "";
      if (currentNs === null) nonEmptyTextChars += text.replace(/\s+/g, "").length;
      return document.createTextNode(text);
    }
    if (node.nodeType === 1) return sanitizeElement(node, currentNs, parentTag);
    return null;
  }

  let rootChildren = Array.from(body?.childNodes || []);
  while (true) {
    const significant = rootChildren.filter(n => n.nodeType === 1 || (n.nodeType === 3 && n.textContent.trim().length > 0));
    if (significant.length === 1 && isBareWrapperDiv(significant[0])) {
      rootChildren = Array.from(significant[0].childNodes || []);
    } else {
      break;
    }
  }

  for (const child of rootChildren) {
    const clean = sanitizeNode(child, null, "");
    if (clean) fragment.append(clean);
  }

  const isPureImagePage = imageCount > 0 && nonEmptyTextChars <= 16;

  return {
    fragment,
    inlineStyles,
    bodyClasses,
    mode,
    chapterHref,
    imageCount,
    nonEmptyTextChars,
    isPureImagePage
  };
}
