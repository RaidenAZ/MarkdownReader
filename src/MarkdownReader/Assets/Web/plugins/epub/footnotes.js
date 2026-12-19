import { sanitizeChapterHtml, splitInternalHref, toEpubDomId } from "./parser.js";

const BLOCK_CONTAINERS = new Set(["ASIDE", "LI", "P", "DIV", "DD", "SECTION", "BLOCKQUOTE", "TD"]);
const FOOTNOTE_CONTAINER_PATTERN = /\b(?:footnote|endnote|note|rearnote|duokan-footnote)\b/i;
const SHORT_MARKER_PATTERN = /^[\[\(〔（【*†‡§]?\s*(?:注|註|fn|n)?\d{1,4}\s*[\]\)〕）】]?$|^[*†‡§]+$/i;
const FOOTNOTE_FRAGMENT_PATTERN = /^(?:fn|note|n|ftn|endnote|footnote|rearnote|en|comment|ch\d+[_-]?fn)[_-]?\w*$/i;
const FOOTNOTE_FILE_PATTERN = /(?:note|endnote|footnote|rearnote|comment)/i;

function isBacklinkOrInsideFootnote(anchor) {
  const epubType = (anchor.getAttribute("data-epub-type") || "").toLowerCase();
  if (/\bbacklink\b/.test(epubType)) return true;

  const role = (anchor.getAttribute("role") || "").toLowerCase();
  if (role === "doc-backlink") return true;

  const cls = (anchor.getAttribute("class") || "").toLowerCase();
  if (/\b(?:backref|footnote-backref|duokan-footnote-back)\b/.test(cls)) return true;

  const text = (anchor.textContent || "").trim();
  if (/^[↩↵↑⬆▲]+$/.test(text)) return true;

  if (anchor.closest('aside, [data-epub-type*="footnote"], [data-epub-type*="endnote"], [data-epub-type*="rearnote"], [role="doc-footnote"], [role="doc-endnote"], .duokan-footnote-content, .duokan-footnote-item, .footnotes')) {
    return true;
  }
  return false;
}

function isExplicitNoteref(anchor) {
  const epubType = (anchor.getAttribute("data-epub-type") || "").toLowerCase();
  if (/\b(?:noteref|annoref)\b/.test(epubType)) return true;

  const role = (anchor.getAttribute("role") || "").toLowerCase();
  if (role === "doc-noteref") return true;

  const cls = (anchor.getAttribute("class") || "").toLowerCase();
  if (/\b(?:duokan-footnote|noteref|footnote-ref|fnref|note-ref)\b/.test(cls)) return true;

  if (anchor.querySelector("img.footnote, img.duokan-footnote")) return true;
  return false;
}

function isFootnoteTriggerAnchor(anchor) {
  if (isExplicitNoteref(anchor)) return true;

  const text = (anchor.textContent || "").trim();
  if (text.length === 0 && anchor.querySelector("img.epub-inline-img")) return true;

  // Heuristic: <sup><a href="#...">1</a></sup> or <a href="#..."><sup>[1]</sup></a> with short marker text
  const inSup = Boolean(anchor.closest("sup") || anchor.querySelector("sup"));
  if (inSup && text.length > 0 && text.length <= 8 && SHORT_MARKER_PATTERN.test(text)) {
    return true;
  }

  return false;
}

function isCrossChapterEndnoteAnchor(anchor, targetPath, fragment) {
  if (!targetPath || !fragment) return false;
  if (isExplicitNoteref(anchor)) return true;
  if (/(?:back|return)/i.test(fragment)) return false;
  if (isFootnoteTriggerAnchor(anchor)) return true;

  // Heuristic non-sup short marker (e.g. <a href="notes.xhtml#fn3">[3]</a>) combined with footnote-like target
  const text = (anchor.textContent || "").trim();
  if (text.length > 0 && text.length <= 8 && SHORT_MARKER_PATTERN.test(text)) {
    if (FOOTNOTE_FRAGMENT_PATTERN.test(fragment) || FOOTNOTE_FILE_PATTERN.test(targetPath)) {
      return true;
    }
  }
  return false;
}

function isLikelyFootnoteTarget(targetEl) {
  if (!targetEl) return false;
  const rawId = targetEl.getAttribute("data-epub-id") || targetEl.id || "";
  // Never mistake a body reference anchor (fnref1, fn1-ref, note_back_1) for a footnote body
  if (/(?:ref|back|return)/i.test(rawId)) return false;

  const epubType = (targetEl.getAttribute("data-epub-type") || "").toLowerCase();
  if (/\b(?:footnote|endnote|rearnote|note)\b/.test(epubType)) return true;

  const role = (targetEl.getAttribute("role") || "").toLowerCase();
  if (role === "doc-footnote" || role === "doc-endnote") return true;

  if (targetEl.tagName === "ASIDE") return true;

  const cls = (targetEl.getAttribute("class") || "") + " " + (targetEl.parentElement?.getAttribute("class") || "");
  if (FOOTNOTE_CONTAINER_PATTERN.test(cls)) return true;

  if (/^(?:fn|note|n|ftn|endnote|footnote)[_-]?\d+$/i.test(rawId)) return true;

  return false;
}

function resolveFootnoteContentElement(targetEl, articleRoot) {
  if (!targetEl) return null;

  const text = (targetEl.textContent || "").trim();
  if (text.length === 0 || targetEl.tagName === "A" || targetEl.tagName === "SPAN") {
    let cur = targetEl.parentElement;
    while (cur && cur !== articleRoot) {
      if (BLOCK_CONTAINERS.has(cur.tagName) && (cur.textContent || "").trim().length > 0) {
        return cur;
      }
      cur = cur.parentElement;
    }
  }
  return targetEl;
}

function neutralizePopoverLinks(root) {
  const candidates = [];
  if (root.nodeType === 1 && root.tagName === "A") candidates.push(root);
  candidates.push(...root.querySelectorAll("a"));

  for (const anchor of candidates) {
    if (!anchor.parentNode) continue;
    const epubType = (anchor.getAttribute("data-epub-type") || "").toLowerCase();
    const role = (anchor.getAttribute("role") || "").toLowerCase();
    const cls = (anchor.getAttribute("class") || "").toLowerCase();
    const text = (anchor.textContent || "").trim();
    if (/\bbacklink\b/.test(epubType) ||
        role === "doc-backlink" ||
        /\b(?:footnote-backref|duokan-footnote-back)\b/.test(cls) ||
        /^[↩↵↑⬆▲]+$/.test(text)) {
      anchor.remove();
      continue;
    }
    if (anchor.getAttribute("data-epub-external") === "true") continue;
    // Neutralize internal EPUB links inside #ref-popover so clicking them cannot trigger bogus folio.local external links
    const span = document.createElement("span");
    while (anchor.firstChild) span.append(anchor.firstChild);
    anchor.parentNode.insertBefore(span, anchor);
    anchor.remove();
  }
}

export function buildCleanFootnoteFragment(sourceEl, unwrapContainer = false) {
  const frag = document.createDocumentFragment();
  const wrapper = document.createElement("div");
  const clone = sourceEl.cloneNode(true);
  wrapper.append(clone);

  for (const el of [clone, ...clone.querySelectorAll("*")]) {
    el.removeAttribute("id");
    el.removeAttribute("data-peek");
    el.removeAttribute("data-target-id");
    el.removeAttribute("data-epub-href");
    if (el.style) {
      el.style.removeProperty("color");
      el.style.removeProperty("background");
      el.style.removeProperty("background-color");
      el.style.removeProperty("text-shadow");
      el.style.removeProperty("font-family");
      el.style.removeProperty("font-size");
    }
  }

  neutralizePopoverLinks(wrapper);

  const normalizedRoot = wrapper.firstElementChild;
  if (!normalizedRoot) {
    while (wrapper.firstChild) frag.append(wrapper.firstChild);
    return frag;
  }

  if (unwrapContainer) {
    while (normalizedRoot.firstChild) frag.append(normalizedRoot.firstChild);
    return frag;
  }

  if (normalizedRoot.tagName === "ASIDE") {
    const items = normalizedRoot.querySelectorAll("li");
    if (items.length === 1) {
      const p = document.createElement("p");
      while (items[0].firstChild) p.append(items[0].firstChild);
      frag.append(p);
      return frag;
    }
    while (normalizedRoot.firstChild) frag.append(normalizedRoot.firstChild);
    return frag;
  }

  if (normalizedRoot.tagName === "LI") {
    const p = document.createElement("p");
    while (normalizedRoot.firstChild) p.append(normalizedRoot.firstChild);
    frag.append(p);
    return frag;
  }

  while (wrapper.firstChild) frag.append(wrapper.firstChild);
  return frag;
}

export function sanitizeFetchedEndnoteHtml(rawHtml, { bookToken = "", baseDir = "", href = "" } = {}) {
  if (!rawHtml || typeof rawHtml !== "string") return null;
  // Wrap rootless fragment in explicit XHTML <body> so parser.js preserves outer <aside>/<p>/<li> intact
  const wrapped = `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xmlns:xlink="http://www.w3.org/1999/xlink"><body>${rawHtml}</body></html>`;
  const parsed = sanitizeChapterHtml(wrapped, {
    bookToken,
    chapterBaseDir: baseDir,
    chapterHref: href,
    resolveResources: true,
    isFixedLayout: false
  });

  const significant = Array.from(parsed.fragment.childNodes || []).filter(
    n => n.nodeType === 1 || (n.nodeType === 3 && n.textContent.trim().length > 0)
  );
  let body;
  if (significant.length === 1 && significant[0].nodeType === 1) {
    body = buildCleanFootnoteFragment(significant[0], false);
  } else {
    const holder = document.createElement("div");
    holder.append(parsed.fragment);
    body = buildCleanFootnoteFragment(holder, true);
  }

  const plainText = (body.textContent || "").trim().replace(/\s+/g, " ");
  if (!plainText) return null;

  return {
    body,
    plainText,
    wide: plainText.length > 160
  };
}

function extractBadgeLabel(anchor, fallbackIndex) {
  const raw = (anchor.textContent || "").trim().replace(/^[\[\(〔（【]+|[\]\)〕）】]+$/g, "").trim();
  if (raw && raw.length <= 6) return raw;
  return String(fallbackIndex);
}

export function collectChapterFootnotes(articleRoot, chapter, options = {}) {
  const {
    onJumpToDomId = null,
    onJumpToChapter = null,
    findSpineIndex = null,
    fetchCrossChapterFragment = null,
    bookToken = ""
  } = options;

  const peekMap = new Map();
  if (!articleRoot || !chapter) return peekMap;

  const baseDir = chapter.baseDir || "";
  const chapterHref = (chapter.href || "").toLowerCase();
  let counter = 0;

  for (const anchor of articleRoot.querySelectorAll("a[data-epub-href]")) {
    if (isBacklinkOrInsideFootnote(anchor)) continue;

    const rawHref = anchor.getAttribute("data-epub-href");
    if (!rawHref) continue;

    const { path: targetPath, fragment } = splitInternalHref(baseDir, rawHref, chapter.href || "");
    if (!fragment) continue;

    const isSameChapter = !targetPath || targetPath.toLowerCase() === chapterHref;
    if (isSameChapter) {
      const targetDomId = toEpubDomId(fragment);
      const targetEl = document.getElementById(targetDomId) ||
        articleRoot.querySelector(`[data-epub-id="${CSS.escape ? CSS.escape(fragment) : fragment}"]`);
      if (!targetEl || !articleRoot.contains(targetEl)) continue;

      const triggerMatch = isFootnoteTriggerAnchor(anchor);
      const targetMatch = isLikelyFootnoteTarget(targetEl);
      if (!triggerMatch && !targetMatch) continue;

      const contentEl = resolveFootnoteContentElement(targetEl, articleRoot);
      const plainText = (contentEl?.textContent || "").trim().replace(/\s+/g, " ");
      if (!plainText) continue;

      counter++;
      const key = `epub-fn:${counter}:${fragment}`;
      const label = extractBadgeLabel(anchor, counter);

      anchor.setAttribute("data-peek", key);
      anchor.setAttribute("data-target-id", targetEl.id || targetDomId);
      anchor.classList.add("epub-noteref");

      peekMap.set(key, {
        kind: "footnote",
        index: label,
        meta: "章内脚注",
        targetId: targetEl.id || targetDomId,
        wide: plainText.length > 160,
        renderBody: () => buildCleanFootnoteFragment(contentEl),
        getCopyText: () => plainText,
        onJump: () => {
          if (typeof onJumpToDomId === "function") onJumpToDomId(targetEl.id || targetDomId);
        }
      });
      continue;
    }

    // Cross-chapter endnote peek (Ticket 11)
    if (typeof fetchCrossChapterFragment !== "function") continue;
    if (!isCrossChapterEndnoteAnchor(anchor, targetPath, fragment)) continue;

    counter++;
    const key = `epub-xfn:${counter}:${targetPath}#${fragment}`;
    const label = extractBadgeLabel(anchor, counter);
    const targetSpine = typeof findSpineIndex === "function" ? findSpineIndex(targetPath) : null;

    anchor.setAttribute("data-peek", key);
    anchor.classList.add("epub-noteref");

    let cachedCopyText = "";
    peekMap.set(key, {
      kind: "footnote",
      index: label,
      meta: "跨章尾注",
      targetId: "",
      wide: false,
      renderBody: async signal => {
        if (signal?.aborted) return null;
        const result = await fetchCrossChapterFragment(targetPath, fragment, signal);
        if (!result || !result.found || !result.html || signal?.aborted) return null;
        const cleaned = sanitizeFetchedEndnoteHtml(result.html, {
          bookToken,
          baseDir: result.baseDir || "",
          href: result.href || targetPath
        });
        if (!cleaned || signal?.aborted) return null;
        cachedCopyText = cleaned.plainText;
        return {
          body: cleaned.body,
          meta: result.chapterTitle ? `尾注 · ${result.chapterTitle}` : "跨章尾注",
          wide: cleaned.wide,
          copyText: cleaned.plainText
        };
      },
      getCopyText: () => cachedCopyText,
      onJump: targetSpine !== null && typeof onJumpToChapter === "function"
        ? () => onJumpToChapter(targetSpine, targetPath, fragment)
        : null
    });
  }

  return peekMap;
}

export function collectSameChapterFootnotes(articleRoot, chapter, onJumpToDomId) {
  return collectChapterFootnotes(articleRoot, chapter, { onJumpToDomId });
}
