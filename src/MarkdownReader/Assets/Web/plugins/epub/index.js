import {
  buildEpubResourceUrl,
  extractDocumentStylesAndBodyClasses,
  parseChapterDocument,
  sanitizeChapterHtml,
  splitInternalHref,
  toEpubDomId
} from "./parser.js";
import { buildChapterStylesheet } from "./css-sanitizer.js";
import { runContrastGuard } from "./contrast-guard.js";
import { collectChapterFootnotes } from "./footnotes.js";

const PLUGIN_CSS_ID = "folio-plugin-epub-css";
const CHAPTER_STYLE_ID = "epub-chapter-style";
const CHAPTER_NAV_ID = "epub-chapter-nav";
const COMPAT_BANNER_ID = "epub-compat-banner";

function ensurePluginStylesheet() {
  let link = document.getElementById(PLUGIN_CSS_ID);
  if (link) {
    link.disabled = false;
    if (link.sheet) return Promise.resolve();
  } else {
    link = document.createElement("link");
    link.id = PLUGIN_CSS_ID;
    link.rel = "stylesheet";
    link.href = "./plugins/epub/epub.css";
    document.head.append(link);
  }

  // Wait for external epub.css to load before running contrast guard & scroll restoration
  // (bounded safety timeout handles non-browser test shims where <link> has no load event)
  return new Promise(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      link.removeEventListener("load", finish);
      link.removeEventListener("error", finish);
      resolve();
    };
    const timer = setTimeout(finish, 180);
    link.addEventListener("load", finish, { once: true });
    link.addEventListener("error", finish, { once: true });
    if (link.sheet) finish();
  });
}

function disablePluginStylesheet() {
  const link = document.getElementById(PLUGIN_CSS_ID);
  if (link) {
    link.disabled = true;
    link.remove();
  }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function waitForAboveFoldImages(container, scroller) {
  const imgs = Array.from(container.querySelectorAll("img"));
  if (imgs.length === 0) return Promise.resolve();

  const viewportHeight = Math.max(scroller?.clientHeight || 800, 600);
  const pending = [];
  for (const img of imgs) {
    if (img.complete) continue;
    const rect = img.getBoundingClientRect?.();
    if (rect && rect.top > viewportHeight * 1.4 && pending.length >= 3) continue;
    pending.push(new Promise(resolve => {
      const done = () => {
        img.removeEventListener("load", done);
        img.removeEventListener("error", done);
        resolve();
      };
      img.addEventListener("load", done, { once: true });
      img.addEventListener("error", done, { once: true });
    }));
  }
  return pending.length ? Promise.all(pending) : Promise.resolve();
}

function flattenTocTree(nodes, out = []) {
  for (const node of nodes || []) {
    const label = node.title || "";
    out.push({
      id: node.id,
      label,
      title: label,
      // 0-based level matching renderer.js setOutline (--level: 0..3)
      level: Math.max(0, Math.min(3, (Number(node.level) || 1) - 1)),
      spineIndex: typeof node.spineIndex === "number" ? node.spineIndex : -1,
      href: node.href || "",
      fragment: node.fragment || null
    });
    if (Array.isArray(node.children) && node.children.length > 0) {
      flattenTocTree(node.children, out);
    }
  }
  return out;
}

function flashTarget(el) {
  if (!el || !el.classList) return;
  el.classList.remove("ref-target-flash");
  el.classList.add("ref-target-flash");
  setTimeout(() => el.classList.remove("ref-target-flash"), 1400);
}

export function createRenderer(host) {
  let abortController = null;
  let chapterAbortController = null;
  let pluginEpoch = 0;
  let chapterRequestId = 0;
  let fragmentRequestId = 0;
  let pendingFragments = new Map();
  let fragmentCache = new Map();
  let searchRequestId = 0;
  let searchDebounceTimer = null;
  let activeSearch = null;
  let pendingSearchHighlight = null;
  let searchHighlightToken = 0;
  let activeBookToken = "";
  let activePath = "";
  let metadata = null;
  let spine = [];
  let spineByHref = new Map();
  let flatToc = [];
  let currentChapter = null;
  let compatBannerDismissed = false;
  let restoringPosition = false;

  function computeScrollRatio() {
    const maxScroll = host.manuscript.scrollHeight - host.manuscript.clientHeight;
    if (maxScroll <= 0) return 0;
    return Math.min(1, Math.max(0, host.manuscript.scrollTop / maxScroll));
  }

  function computeOverallRatio(chapter, scrollRatio = 0) {
    if (!chapter) return 0;
    const start = Number(chapter.progressStart) || 0;
    const span = Number(chapter.progressSpan) || 0;
    return Math.min(1, Math.max(0, start + span * Math.min(1, Math.max(0, scrollRatio))));
  }

  function computeOverallPercent(chapter, scrollRatio = 0) {
    return Math.round(computeOverallRatio(chapter, scrollRatio) * 100);
  }

  function findActiveTocId() {
    if (!currentChapter || flatToc.length === 0) return null;
    const curSpine = currentChapter.spineIndex;

    const sameChapter = flatToc.filter(item => item.spineIndex === curSpine);
    if (sameChapter.length > 0) {
      const anchored = sameChapter.filter(item => item.fragment);
      if (anchored.length > 0) {
        const threshold = (host.manuscript.getBoundingClientRect?.().top || 0) + 96;
        let best = sameChapter[0];
        for (const item of anchored) {
          const el = document.getElementById(toEpubDomId(item.fragment));
          if (el && host.article.contains(el)) {
            const top = el.getBoundingClientRect?.().top;
            if (typeof top === "number" && top <= threshold) best = item;
          }
        }
        return best.id;
      }
      return sameChapter[0].id;
    }

    let preceding = null;
    for (const item of flatToc) {
      if (item.spineIndex >= 0 && item.spineIndex <= curSpine) {
        if (!preceding || item.spineIndex >= preceding.spineIndex) preceding = item;
      }
    }
    return preceding ? preceding.id : flatToc[0]?.id || null;
  }

  function syncActiveTocHighlight() {
    const activeId = findActiveTocId();
    if (activeId) host.setActiveOutlineId(activeId);
  }

  function mountOutline() {
    if (flatToc.length === 0) {
      host.clearOutline();
      return;
    }
    host.setOutline(flatToc, {
      title: "目录",
      activeId: findActiveTocId(),
      onSelect: item => {
        if (!item) return;
        if (currentChapter && item.spineIndex === currentChapter.spineIndex) {
          chapterRequestId++;
          pendingSearchHighlight = null;
          if (item.fragment) {
            scrollToEpubFragment(item.fragment, true);
          } else {
            host.setScrollTop(0);
            host.syncContent?.({ resetPin: true });
          }
          host.setActiveOutlineId(item.id);
          saveCurrentProgress();
          return;
        }
        if (item.spineIndex >= 0) {
          requestChapter(item.spineIndex, item.href, item.fragment);
        } else if (item.href) {
          const matched = findSpineIndex(item.href);
          if (matched !== null) requestChapter(matched, item.href, item.fragment);
        }
      }
    });
  }

  function findSpineIndex(href) {
    if (!href) return null;
    const lower = href.toLowerCase();
    return spineByHref.has(lower) ? spineByHref.get(lower) : null;
  }

  function scrollToDomId(domId, smooth = false) {
    if (!domId) return false;
    const targetEl = document.getElementById(domId);
    if (targetEl && host.article.contains(targetEl)) {
      targetEl.scrollIntoView({ block: "start", behavior: smooth ? "smooth" : "auto" });
      host.focusSpotlightElement?.(targetEl, { pin: true, scrollGraceMs: smooth ? 520 : 0 });
      if (smooth) flashTarget(targetEl);
      return true;
    }
    return false;
  }

  function scrollToEpubFragment(rawFragment, smooth = false) {
    if (!rawFragment) return false;
    const domId = toEpubDomId(rawFragment);
    const targetEl = document.getElementById(domId) ||
      host.article.querySelector(`[data-epub-id="${CSS.escape ? CSS.escape(rawFragment) : rawFragment}"]`);
    if (targetEl && host.article.contains(targetEl)) {
      targetEl.scrollIntoView({ block: "start", behavior: smooth ? "smooth" : "auto" });
      host.focusSpotlightElement?.(targetEl, { pin: true, scrollGraceMs: smooth ? 520 : 0 });
      if (smooth) flashTarget(targetEl);
      return true;
    }
    return false;
  }

  function detectActiveTopFragment() {
    const topThreshold = (host.manuscript.getBoundingClientRect?.().top || 0) + 64;
    let found = null;
    for (const el of host.article.querySelectorAll("[data-epub-id]")) {
      const rect = el.getBoundingClientRect?.();
      if (!rect) break;
      if (rect.top <= topThreshold) found = el.getAttribute("data-epub-id");
      else break;
    }
    return found;
  }

  function saveCurrentProgress() {
    if (!currentChapter || !activePath || restoringPosition) return;
    if (!host.getReadingState().reading?.rememberProgress) return;

    const ratio = computeScrollRatio();
    const overallRatio = computeOverallRatio(currentChapter, ratio);
    const fragment = ratio > 0.01 ? detectActiveTopFragment() : null;
    host.sendPluginMessage("epub", "saveProgress", {
      path: activePath,
      spineIndex: currentChapter.spineIndex,
      href: currentChapter.href,
      ratio,
      fragment,
      overallRatio
    });
  }

  function renderCompatBanner(chapter, chapterSignal) {
    document.getElementById(COMPAT_BANNER_ID)?.remove();
    if (compatBannerDismissed) return;

    const isFxl = Boolean(chapter.isFixedLayout || metadata?.isFixedLayout);
    const isVert = Boolean(chapter.isVertical || (metadata?.pageProgressionDirection || "").toLowerCase() === "rtl");
    if (!isFxl && !isVert) return;

    const reason = isFxl && isVert
      ? "本书为固定版式（FXL）且含竖排样式，已自动降级为横排流式阅读以保证清晰可读。"
      : isFxl
        ? "本书为固定版式（FXL）电子书，已自动降级为横排流式阅读。"
        : "本书包含竖排（vertical-rl）排版，已自动降级为横排阅读并保留双语注音。";

    const banner = document.createElement("div");
    banner.id = COMPAT_BANNER_ID;
    banner.className = "epub-compat-banner";
    banner.setAttribute("role", "status");

    const text = document.createElement("span");
    text.textContent = reason;

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.textContent = "×";
    closeBtn.title = "关闭提示";
    closeBtn.setAttribute("aria-label", "关闭兼容性提示");
    closeBtn.addEventListener("click", () => {
      compatBannerDismissed = true;
      banner.remove();
    }, { signal: chapterSignal });

    banner.append(text, closeBtn);
    host.page.insertBefore(banner, host.article);
  }

  function renderMetadata(chapter, isPureImagePage) {
    const metaEl = host.metadata;
    metaEl.replaceChildren();
    metaEl.classList.add("is-epub");

    const titleSpan = document.createElement("span");
    titleSpan.className = "epub-meta-title";
    titleSpan.textContent = metadata?.title || chapter.title || "EPUB";
    metaEl.append(titleSpan);

    const addPart = text => {
      const sep = document.createElement("span");
      sep.className = "epub-meta-sep";
      sep.textContent = "·";
      const span = document.createElement("span");
      span.textContent = text;
      metaEl.append(sep, span);
    };

    if (metadata?.author) addPart(metadata.author);
    addPart(`第 ${chapter.spineIndex + 1} / ${chapter.totalChapters} 节`);

    const pct = computeOverallPercent(chapter, 0);
    const pctSpan = document.createElement("span");
    pctSpan.dataset.epubProgress = "true";
    pctSpan.textContent = `全书进度 ${pct}%`;
    const sep = document.createElement("span");
    sep.className = "epub-meta-sep";
    sep.textContent = "·";
    metaEl.append(sep, pctSpan);

    if (!isPureImagePage && !chapter.isCoverPage) {
      const charCount = host.article.textContent?.replace(/\s+/g, "").length || 0;
      const mins = Math.max(1, Math.round(charCount / 420));
      if (charCount >= 120) addPart(`本章约 ${mins} 分钟`);
    }
  }

  function updateProgressMeta() {
    if (!currentChapter) return;
    const el = host.metadata.querySelector("[data-epub-progress]");
    if (!el) return;
    el.textContent = `全书进度 ${computeOverallPercent(currentChapter, computeScrollRatio())}%`;
  }

  function renderChapterNav(chapter, chapterSignal) {
    document.getElementById(CHAPTER_NAV_ID)?.remove();

    const nav = document.createElement("nav");
    nav.id = CHAPTER_NAV_ID;
    nav.className = "epub-chapter-nav";
    nav.setAttribute("aria-label", "章节切换");

    const prevIndex = chapter.spineIndex - 1;
    const nextIndex = chapter.spineIndex + 1;
    const prevSummary = prevIndex >= 0 ? spine[prevIndex] : null;
    const nextSummary = nextIndex < spine.length ? spine[nextIndex] : null;

    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "epub-nav-btn is-prev";
    prevBtn.disabled = !prevSummary;
    const prevDir = document.createElement("span");
    prevDir.className = "epub-nav-dir";
    prevDir.textContent = "← 上一章";
    const prevLabel = document.createElement("span");
    prevLabel.className = "epub-nav-label";
    prevLabel.textContent = prevSummary ? prevSummary.title : "已是首节";
    prevBtn.append(prevDir, prevLabel);
    if (prevSummary) {
      prevBtn.addEventListener("click", () => requestChapter(prevIndex, null, null), { signal: chapterSignal });
    }

    const pos = document.createElement("span");
    pos.className = "epub-nav-pos";
    pos.textContent = `${chapter.spineIndex + 1} / ${chapter.totalChapters}`;

    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "epub-nav-btn is-next";
    nextBtn.disabled = !nextSummary;
    const nextDir = document.createElement("span");
    nextDir.className = "epub-nav-dir";
    nextDir.textContent = "下一章 →";
    const nextLabel = document.createElement("span");
    nextLabel.className = "epub-nav-label";
    nextLabel.textContent = nextSummary ? nextSummary.title : "已是末节";
    nextBtn.append(nextDir, nextLabel);
    if (nextSummary) {
      nextBtn.addEventListener("click", () => requestChapter(nextIndex, null, null), { signal: chapterSignal });
    }

    nav.append(prevBtn, pos, nextBtn);
    host.page.append(nav);
  }

  function mountChapterStyles(compiled) {
    document.getElementById(CHAPTER_STYLE_ID)?.remove();
    if (!compiled.cssText) return;
    const styleEl = document.createElement("style");
    styleEl.id = CHAPTER_STYLE_ID;
    styleEl.textContent = compiled.cssText;
    document.head.append(styleEl);
  }

  function enhanceDataTables() {
    for (const wrap of host.article.querySelectorAll(".epub-data-table-wrap")) {
      const table = wrap.querySelector("table.epub-data-table");
      if (table) host.enhanceTable(wrap, table);
    }
  }

  function refineInlineImagesAfterLoad(epoch, chapterSignal) {
    for (const img of host.article.querySelectorAll("img:not(.epub-inline-img)")) {
      const check = () => {
        if (epoch !== pluginEpoch || !img.isConnected) return;
        const natH = img.naturalHeight || 0;
        const rectH = img.getBoundingClientRect?.().height || 0;
        const isSmall = (natH > 0 && natH <= 32) || (rectH > 0 && rectH <= 28);
        if (isSmall) {
          const p = img.closest("p, li, td, th, dd");
          const textLen = p ? (p.textContent || "").replace(/\s+/g, "").length : 0;
          if (textLen >= 1) {
            img.classList.add("epub-inline-img");
            img.classList.remove("epub-diagram-surface");
          }
        }
      };
      if (img.complete) check();
      else if (chapterSignal) img.addEventListener("load", check, { once: true, signal: chapterSignal });
    }
  }

  async function restoreChapterPosition(chapter, targetFragment, restoreProgress, saveAfter, epoch, reqId, isExempt = false) {
    restoringPosition = true;
    try {
      await Promise.race([waitForAboveFoldImages(host.article, host.manuscript), delay(120)]);
      if (epoch !== pluginEpoch || reqId !== chapterRequestId) return;

      if (targetFragment) {
        scrollToEpubFragment(targetFragment, false);
      } else if (restoreProgress && restoreProgress.spineIndex === chapter.spineIndex && restoreProgress.ratio > 0) {
        const maxScroll = Math.max(0, host.manuscript.scrollHeight - host.manuscript.clientHeight);
        if (maxScroll > 0) {
          host.setScrollTop(Math.round(Math.min(1, Math.max(0, restoreProgress.ratio)) * maxScroll));
        } else if (restoreProgress.fragment) {
          scrollToEpubFragment(restoreProgress.fragment, false);
        }
      }
      updateProgressMeta();
      syncActiveTocHighlight();
      host.syncContent?.({ exempt: isExempt });
    } finally {
      if (epoch === pluginEpoch && reqId === chapterRequestId) {
        restoringPosition = false;
        if (saveAfter) saveCurrentProgress();
      }
    }
  }

  function renderChapter(chapter, targetFragment = null, restoreProgress = null, saveAfterChapterChange = false) {
    // Abort previous chapter's DOM listeners immediately so detached buttons/images are GC'd
    cancelPendingFragments();
    chapterAbortController?.abort();
    chapterAbortController = new AbortController();
    const chapterSignal = chapterAbortController.signal;

    const epoch = pluginEpoch;
    const reqId = chapterRequestId;
    currentChapter = chapter;
    restoringPosition = false;
    host.hideRefPopover(true);
    host.registerPeekEntries(new Map());

    const isFixedLayout = Boolean(chapter.isFixedLayout || metadata?.isFixedLayout);

    // Parse chapter once, compile Readium CSS with bodyClasses, then sanitize DOM with compiled fontMap
    const parsedDoc = parseChapterDocument(chapter.html || "");
    const { inlineStyles, bodyClasses } = extractDocumentStylesAndBodyClasses(parsedDoc.doc);
    const compiledStyles = buildChapterStylesheet(chapter.stylesheets || [], inlineStyles, {
      bookToken: activeBookToken,
      chapterBaseDir: chapter.baseDir || "",
      bodyClasses,
      isFixedLayout
    });
    mountChapterStyles(compiledStyles);

    const parsed = sanitizeChapterHtml(parsedDoc.doc, {
      parsedDoc,
      bookToken: activeBookToken,
      chapterBaseDir: chapter.baseDir || "",
      chapterHref: chapter.href || "",
      fontMap: compiledStyles.fontMap,
      isFixedLayout
    });

    // Flat mount chapter block nodes directly inside #article.epub-root (no single wrapper div)
    host.article.className = "epub-root";
    for (const bodyCls of parsed.bodyClasses || []) {
      host.article.classList.add(bodyCls);
    }
    const isExempt = parsed.isPureImagePage || Boolean(chapter.isCoverPage);
    if (isExempt) {
      host.article.classList.add("is-pure-image-page");
    }

    if (chapter.spineIndex === 0 &&
        !chapter.isCoverPage &&
        !metadata?.firstSpineIsCoverPage &&
        metadata?.coverHref) {
      const coverUrl = buildEpubResourceUrl(activeBookToken, metadata.coverHref);
      if (coverUrl) {
        const fig = document.createElement("figure");
        fig.className = "epub-cover epub-generated-cover";
        const img = document.createElement("img");
        img.src = coverUrl;
        img.alt = metadata?.title ? `${metadata.title} 封面` : "封面";
        img.decoding = "async";
        fig.append(img);
        parsed.fragment.prepend(fig);
      }
    }

    host.article.replaceChildren(parsed.fragment);
    enhanceDataTables();
    refineInlineImagesAfterLoad(epoch, chapterSignal);

    const peekMap = collectChapterFootnotes(host.article, chapter, {
      bookToken: activeBookToken,
      findSpineIndex,
      onJumpToDomId: domId => {
        scrollToDomId(domId, true);
        syncActiveTocHighlight();
      },
      onJumpToChapter: (targetSpine, targetHref, targetFrag) => {
        requestChapter(targetSpine, targetHref, targetFrag);
      },
      fetchCrossChapterFragment
    });
    host.registerPeekEntries(peekMap);

    renderMetadata(chapter, parsed.isPureImagePage);
    renderCompatBanner(chapter, chapterSignal);
    renderChapterNav(chapter, chapterSignal);
    host.showManuscript();
    host.setScrollTop(0);

    // Post-Render Computed Contrast Guard (runs after epub.css & chapter styles are mounted)
    runContrastGuard(host.article, Boolean(host.getReadingState().dark));
    host.syncContent?.({ exempt: isExempt, resetPin: true });

    const matchedSearch = pendingSearchHighlight &&
      pendingSearchHighlight.spineIndex === chapter.spineIndex &&
      pendingSearchHighlight.requestId === reqId
      ? pendingSearchHighlight
      : null;
    pendingSearchHighlight = null;
    const hlToken = ++searchHighlightToken;

    syncActiveTocHighlight();
    if (matchedSearch) {
      host.highlightInPageMatch?.(matchedSearch.query, matchedSearch.matchIndex);
      void (async () => {
        restoringPosition = true;
        try {
          await Promise.race([waitForAboveFoldImages(host.article, host.manuscript), delay(120)]);
          if (epoch !== pluginEpoch || reqId !== chapterRequestId || hlToken !== searchHighlightToken) return;
          if (host.isFindOpen && !host.isFindOpen()) return;
          host.highlightInPageMatch?.(matchedSearch.query, matchedSearch.matchIndex);
          updateProgressMeta();
          syncActiveTocHighlight();
        } finally {
          if (epoch === pluginEpoch && reqId === chapterRequestId) {
            restoringPosition = false;
            if (saveAfterChapterChange) saveCurrentProgress();
          }
        }
      })();
      return;
    }

    host.refreshFind(false);

    if (targetFragment || (restoreProgress && restoreProgress.ratio > 0)) {
      void restoreChapterPosition(chapter, targetFragment, restoreProgress, saveAfterChapterChange, epoch, reqId, isExempt);
    } else if (saveAfterChapterChange) {
      saveCurrentProgress();
    }
  }

  function cancelPendingFragments() {
    for (const entry of pendingFragments.values()) {
      entry.cancel();
    }
    pendingFragments.clear();
  }

  function fetchCrossChapterFragment(href, fragment, signal) {
    if (!activeBookToken || !href || !fragment || signal?.aborted) {
      return Promise.resolve(null);
    }

    const cacheKey = `${href.toLowerCase()}#${fragment}`;
    if (fragmentCache.has(cacheKey)) {
      return Promise.resolve(fragmentCache.get(cacheKey));
    }

    const reqId = ++fragmentRequestId;
    const reqEpoch = pluginEpoch;
    const reqBookToken = activeBookToken;

    return new Promise(resolve => {
      let settled = false;
      const finish = value => {
        if (settled) return;
        settled = true;
        pendingFragments.delete(reqId);
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const onAbort = () => finish(null);

      pendingFragments.set(reqId, {
        epoch: reqEpoch,
        bookToken: reqBookToken,
        cacheKey,
        resolve: finish,
        cancel: () => finish(null)
      });

      if (signal) {
        if (signal.aborted) {
          finish(null);
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      host.sendPluginMessage("epub", "fetchFragment", {
        bookToken: reqBookToken,
        requestId: reqId,
        href,
        fragment
      });
    });
  }

  function cancelActiveSearch() {
    if (searchDebounceTimer !== null) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    activeSearch = null;
  }

  function handleFullBookSearch(searchTerm, options = {}) {
    if (options.scopeId === "cancel") {
      const hadActive = Boolean(activeSearch);
      cancelActiveSearch();
      searchHighlightToken++;
      pendingSearchHighlight = null;
      if (hadActive && activeBookToken) {
        host.sendPluginMessage("epub", "searchBook", {
          bookToken: activeBookToken,
          requestId: ++searchRequestId,
          query: ""
        });
      }
      return true;
    }
    if (options.scopeId !== "book") return false;
    const hadActive = Boolean(activeSearch);
    cancelActiveSearch();
    searchHighlightToken++;
    pendingSearchHighlight = null;
    const reqId = ++searchRequestId;
    const q = String(searchTerm || "").trim();
    const signal = options.signal || null;
    const setResults = typeof options.setResults === "function" ? options.setResults : null;

    if (!q || !activeBookToken || signal?.aborted) {
      if (hadActive && activeBookToken) {
        host.sendPluginMessage("epub", "searchBook", {
          bookToken: activeBookToken,
          requestId: reqId,
          query: ""
        });
      }
      return true;
    }

    const reqEpoch = pluginEpoch;
    const reqBookToken = activeBookToken;
    activeSearch = { requestId: reqId, epoch: reqEpoch, bookToken: reqBookToken, signal, setResults };

    if (signal) {
      signal.addEventListener("abort", () => {
        if (activeSearch?.requestId === reqId) cancelActiveSearch();
      }, { once: true });
    }

    setResults?.({ loading: true });

    const dispatch = () => {
      if (signal?.aborted || reqEpoch !== pluginEpoch || activeSearch?.requestId !== reqId) return;
      host.sendPluginMessage("epub", "searchBook", {
        bookToken: reqBookToken,
        requestId: reqId,
        query: q
      });
    };

    if (options.immediate) {
      dispatch();
    } else {
      searchDebounceTimer = setTimeout(() => {
        searchDebounceTimer = null;
        dispatch();
      }, 140);
    }
    return true;
  }

  function handleSelectSearchResult(hit, group, searchQuery) {
    if (!hit || !group || !searchQuery) return;
    searchHighlightToken++;
    if (currentChapter && currentChapter.spineIndex === group.spineIndex) {
      chapterRequestId++;
      pendingSearchHighlight = null;
      host.highlightInPageMatch?.(searchQuery, hit.matchIndex);
      syncActiveTocHighlight();
      saveCurrentProgress();
      return;
    }

    const nextReqId = chapterRequestId + 1;
    pendingSearchHighlight = {
      spineIndex: group.spineIndex,
      query: searchQuery,
      matchIndex: hit.matchIndex,
      requestId: nextReqId
    };
    requestChapter(group.spineIndex, null, null, true);
  }

  function requestChapter(spineIndex, href, fragment, keepPendingSearch = false) {
    if (!activeBookToken) return;
    cancelPendingFragments();
    if (!keepPendingSearch) pendingSearchHighlight = null;
    saveCurrentProgress();
    const requestId = ++chapterRequestId;
    host.sendPluginMessage("epub", "loadChapter", {
      bookToken: activeBookToken,
      requestId,
      spineIndex: typeof spineIndex === "number" ? spineIndex : null,
      href: href || null,
      fragment: fragment || null
    });
  }

  function onArticleClick(event) {
    if (!currentChapter) return;

    const inlineImg = event.target?.closest?.("img.epub-inline-img");
    if (inlineImg && host.article.contains(inlineImg)) {
      if (!inlineImg.closest("a[data-epub-href], a[data-peek], a[data-epub-external]")) {
        event.preventDefault();
        return;
      }
    }

    const anchor = event.target?.closest?.("a");
    if (anchor && host.article.contains(anchor)) {
      if (anchor.dataset.epubExternal === "true") {
        event.preventDefault();
        const url = anchor.getAttribute("href");
        if (url) host.openExternalLink(url);
        return;
      }
      const rawHref = anchor.getAttribute("data-epub-href");
      if (rawHref) {
        event.preventDefault();
        host.hideRefPopover(true);
        const { path: targetPath, fragment } = splitInternalHref(
          currentChapter.baseDir || "",
          rawHref,
          currentChapter.href || ""
        );
        if (!targetPath) return;

        if (targetPath.toLowerCase() === (currentChapter.href || "").toLowerCase()) {
          chapterRequestId++;
          pendingSearchHighlight = null;
          if (fragment) scrollToEpubFragment(fragment, true);
          else {
            host.setScrollTop(0);
            host.syncContent?.({ resetPin: true });
          }
          syncActiveTocHighlight();
          saveCurrentProgress();
          return;
        }

        const targetSpine = findSpineIndex(targetPath);
        if (targetSpine !== null) requestChapter(targetSpine, targetPath, fragment);
        return;
      }
    }

    // Open Lightbox for transparent diagram PNG/SVG images preserving dark-mode backing class
    const diagramImg = event.target?.closest?.("img.epub-diagram-surface:not(.epub-inline-img)");
    if (diagramImg && host.article.contains(diagramImg) && diagramImg.src && !host.article.classList.contains("is-pure-image-page")) {
      event.preventDefault();
      const clone = document.createElement("img");
      clone.src = diagramImg.src;
      clone.alt = diagramImg.alt || "";
      clone.className = "epub-diagram-surface";
      host.openLightbox(clone, diagramImg.alt || diagramImg.title || "图表预览", false, diagramImg);
      return;
    }

    const svg = event.target?.closest?.("svg.epub-svg-graphic");
    if (svg && host.article.contains(svg)) {
      const rect = svg.getBoundingClientRect?.();
      if (!rect || Math.max(rect.width, rect.height) >= 48) {
        event.preventDefault();
        const clone = svg.cloneNode(true);
        // Avoid duplicating DOM IDs when cloned into Lightbox; keep .epub-diagram-surface for dark-mode contrast!
        for (const el of [clone, ...clone.querySelectorAll("[id]")]) el.removeAttribute("id");
        clone.classList.add("epub-diagram-surface");
        host.openLightbox(clone, svg.getAttribute("aria-label") || "插图预览", true, svg);
      }
    }
  }

  function onKeyDown(event) {
    if (!currentChapter || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const tag = event.target?.tagName?.toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select" || event.target?.isContentEditable) return;

    if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (currentChapter.spineIndex > 0) requestChapter(currentChapter.spineIndex - 1, null, null);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      if (currentChapter.spineIndex + 1 < currentChapter.totalChapters) requestChapter(currentChapter.spineIndex + 1, null, null);
    }
  }

  function cleanupDomAndListeners() {
    pluginEpoch++;
    chapterRequestId++;
    fragmentRequestId++;
    searchRequestId++;
    searchHighlightToken++;
    cancelPendingFragments();
    cancelActiveSearch();
    pendingSearchHighlight = null;
    fragmentCache.clear();
    restoringPosition = false;
    chapterAbortController?.abort();
    chapterAbortController = null;
    abortController?.abort();
    abortController = null;

    document.getElementById(CHAPTER_STYLE_ID)?.remove();
    disablePluginStylesheet();
    host.article.className = "";
    host.article.replaceChildren();
    host.metadata.classList.remove("is-epub");
    host.metadata.replaceChildren();
    document.getElementById(CHAPTER_NAV_ID)?.remove();
    document.getElementById(COMPAT_BANNER_ID)?.remove();
    host.clearOutline();
    host.configureFind({ placeholder: "在本文中查找", scopes: null, onScopeSearch: null, onSelectResult: null });
    host.clearFind();
    host.hideRefPopover(true);
    host.registerPeekEntries(new Map());

    activeBookToken = "";
    activePath = "";
    metadata = null;
    spine = [];
    spineByHref = new Map();
    flatToc = [];
    currentChapter = null;
    compatBannerDismissed = false;
  }

  return {
    async mount(payload) {
      cleanupDomAndListeners();
      const mountEpoch = pluginEpoch;
      abortController = new AbortController();

      // Await epub.css stylesheet before rendering & running Contrast Guard / scroll restore
      await ensurePluginStylesheet();
      if (mountEpoch !== pluginEpoch) return;

      activeBookToken = payload.bookToken || "";
      activePath = payload.path || "";
      metadata = payload.metadata || {};
      spine = Array.isArray(payload.spine) ? payload.spine : [];
      spineByHref = new Map(spine.map(item => [String(item.href || "").toLowerCase(), item.index]));
      flatToc = flattenTocTree(payload.toc || []);

      host.configureFind({
        placeholder: "在当前章中查找",
        scopes: [
          { id: "chapter", label: "本章", local: true, placeholder: "在当前章中查找" },
          { id: "book", label: "全书", local: false, placeholder: "在全书中查找" }
        ],
        defaultScope: "chapter",
        onScopeSearch: handleFullBookSearch,
        onSelectResult: handleSelectSearchResult
      });
      document.addEventListener("keydown", onKeyDown, { signal: abortController.signal });
      host.article.addEventListener("click", onArticleClick, { signal: abortController.signal });

      mountOutline();
      if (payload.chapter) {
        renderChapter(payload.chapter, payload.targetFragment || null, payload.progress || null, false);
      }
    },

    handleMessage(kind, payload) {
      if (!payload || payload.bookToken !== activeBookToken) return;
      if (kind === "chapter") {
        if (typeof payload.requestId === "number" && payload.requestId !== chapterRequestId) return;
        if (payload.chapter) {
          renderChapter(payload.chapter, payload.targetFragment || null, null, true);
        }
        return;
      }
      if (kind === "fragment") {
        const pending = pendingFragments.get(payload.requestId);
        if (!pending || pending.epoch !== pluginEpoch || pending.bookToken !== activeBookToken) return;
        if (payload.found && payload.html) {
          if (fragmentCache.size >= 64) {
            const oldestKey = fragmentCache.keys().next().value;
            if (oldestKey !== undefined) fragmentCache.delete(oldestKey);
          }
          fragmentCache.set(pending.cacheKey, payload);
        }
        pending.resolve(payload);
        return;
      }
      if (kind === "searchResults") {
        if (!activeSearch) return;
        if (payload.requestId !== activeSearch.requestId ||
            activeSearch.epoch !== pluginEpoch ||
            activeSearch.bookToken !== activeBookToken ||
            activeSearch.signal?.aborted) {
          return;
        }
        activeSearch.setResults?.(payload);
      }
    },

    onStateChange(change) {
      if (change?.themeChanged && currentChapter) {
        runContrastGuard(host.article, Boolean(change.dark));
      }
    },

    onScroll() {
      updateProgressMeta();
      syncActiveTocHighlight();
    },

    saveProgress() {
      saveCurrentProgress();
    },

    unmount() {
      cleanupDomAndListeners();
    }
  };
}
