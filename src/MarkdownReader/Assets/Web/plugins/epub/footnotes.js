import { splitInternalHref, toEpubDomId } from "./parser.js";

const BLOCK_CONTAINERS = new Set(["ASIDE", "LI", "P", "DIV", "DD", "SECTION", "BLOCKQUOTE", "TD"]);
const FOOTNOTE_CONTAINER_PATTERN = /\b(?:footnote|endnote|note|rearnote|duokan-footnote)\b/i;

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

function isFootnoteTriggerAnchor(anchor) {
  const epubType = (anchor.getAttribute("data-epub-type") || "").toLowerCase();
  if (/\b(?:noteref|annoref)\b/.test(epubType)) return true;

  const role = (anchor.getAttribute("role") || "").toLowerCase();
  if (role === "doc-noteref") return true;

  const cls = (anchor.getAttribute("class") || "").toLowerCase();
  if (/\b(?:duokan-footnote|noteref|footnote-ref|fnref|note-ref)\b/.test(cls)) return true;

  // Duokan / icon-only footnote trigger (never hijack regular prose links that happen to include an inline icon)
  if (anchor.querySelector("img.footnote, img.duokan-footnote")) return true;
  const text = (anchor.textContent || "").trim();
  if (text.length === 0 && anchor.querySelector("img.epub-inline-img")) return true;

  // Heuristic: <sup><a href="#...">1</a></sup> or <a href="#..."><sup>[1]</sup></a> with short marker text
  const inSup = Boolean(anchor.closest("sup") || anchor.querySelector("sup"));
  if (inSup && text.length > 0 && text.length <= 8 && /^[\[\(〔（【*†‡§]?\s*(?:注|註|fn|n)?\d{1,3}\s*[\]\)〕）】]?$|^[*†‡]+$/i.test(text)) {
    return true;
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

function buildCleanFootnoteFragment(sourceEl) {
  const frag = document.createDocumentFragment();
  const clone = sourceEl.cloneNode(true);

  for (const el of [clone, ...clone.querySelectorAll("*")]) {
    el.removeAttribute("id");
    el.removeAttribute("data-peek");
    el.removeAttribute("data-target-id");
    if (el.style) {
      el.style.removeProperty("color");
      el.style.removeProperty("background");
      el.style.removeProperty("background-color");
      el.style.removeProperty("text-shadow");
    }
  }

  for (const back of clone.querySelectorAll('a[data-epub-type*="backlink"], a[role="doc-backlink"], a.footnote-backref')) {
    back.remove();
  }

  if (clone.tagName === "ASIDE") {
    const items = clone.querySelectorAll("li");
    if (items.length === 1) {
      const p = document.createElement("p");
      while (items[0].firstChild) p.append(items[0].firstChild);
      frag.append(p);
      return frag;
    }
    while (clone.firstChild) frag.append(clone.firstChild);
    return frag;
  }

  if (clone.tagName === "LI") {
    const p = document.createElement("p");
    while (clone.firstChild) p.append(clone.firstChild);
    frag.append(p);
    return frag;
  }

  frag.append(clone);
  return frag;
}

function extractBadgeLabel(anchor, fallbackIndex) {
  const raw = (anchor.textContent || "").trim().replace(/^[\[\(〔（【]+|[\]\)〕）】]+$/g, "").trim();
  if (raw && raw.length <= 6) return raw;
  return String(fallbackIndex);
}

export function collectSameChapterFootnotes(articleRoot, chapter, onJumpToDomId) {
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
    if (targetPath && targetPath.toLowerCase() !== chapterHref) continue;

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
  }

  return peekMap;
}
