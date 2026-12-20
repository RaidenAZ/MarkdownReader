const SKIP_TAGS = new Set([
  "hr", "script", "style", "template", "noscript", "br", "nav"
]);

const ATOMIC_TAGS = new Set([
  "p", "h1", "h2", "h3", "h4", "h5", "h6",
  "li", "blockquote", "pre", "figure", "table", "dt", "dd", "summary"
]);

const ATOMIC_CLASSES = [
  "code-block", "mermaid-block", "table-scroll", "alert",
  "math-display", "katex-display", "doc-error-card"
];

const INLINE_TAGS = new Set([
  "a", "abbr", "b", "bdi", "bdo", "cite", "code", "data", "del", "dfn",
  "em", "i", "ins", "kbd", "mark", "q", "rb", "rp", "rt", "rtc", "ruby",
  "s", "samp", "small", "span", "strong", "sub", "sup", "time", "u", "var", "wbr"
]);

const MEDIA_TAGS = new Set(["img", "svg", "math", "canvas", "video"]);
const MEDIA_SELECTOR = "img, svg, math, canvas, video, pre, code";
const INTERACTIVE_SELECTOR = "a, button, summary, input, select, textarea, label";
const PIN_RELEASE_DISTANCE = 96;
const DEFAULT_SCROLL_GRACE_MS = 520;

const nowMs = () => (typeof performance !== "undefined" && typeof performance.now === "function")
  ? performance.now()
  : Date.now();

function getTag(el) {
  return (el?.localName || el?.tagName || "").toLowerCase();
}

function hasAtomicClass(el) {
  const list = el?.classList;
  if (!list) return false;
  for (const cls of ATOMIC_CLASSES) {
    if (list.contains(cls)) return true;
  }
  return false;
}

function hasVisibleContent(el) {
  if (!el) return false;
  if ((el.textContent || "").trim().length > 0) return true;
  const tag = getTag(el);
  if (MEDIA_TAGS.has(tag) || tag === "pre" || tag === "code") return true;
  return Boolean(el.querySelector?.(MEDIA_SELECTOR));
}

function hasBlockSibling(parent, self) {
  for (const child of parent?.children ?? []) {
    if (child === self) continue;
    const tag = getTag(child);
    if (SKIP_TAGS.has(tag) || INLINE_TAGS.has(tag) || MEDIA_TAGS.has(tag)) continue;
    return true;
  }
  return false;
}

function clearUnitAttributes(root) {
  for (const el of root?.querySelectorAll?.("[data-spotlight-unit], [data-spotlight-lit]") ?? []) {
    el.removeAttribute("data-spotlight-unit");
    el.removeAttribute("data-spotlight-lit");
  }
}

export function collectSpotlightUnits(root) {
  if (!root) return [];
  clearUnitAttributes(root);

  const units = [];
  const emit = el => {
    el.setAttribute("data-spotlight-unit", "");
    units.push(el);
  };

  const walk = (el, parent, isRootChild) => {
    if (!el || el.nodeType !== 1) return;
    if (el.hidden || el.hasAttribute?.("data-spotlight-skip")) return;

    const tag = getTag(el);
    if (!tag || SKIP_TAGS.has(tag)) return;

    if (hasAtomicClass(el)) {
      if (hasVisibleContent(el)) emit(el);
      return;
    }

    if (tag === "details" && !el.open) {
      if (hasVisibleContent(el)) emit(el);
      return;
    }

    if (ATOMIC_TAGS.has(tag)) {
      if (hasVisibleContent(el)) emit(el);
      return;
    }

    if (INLINE_TAGS.has(tag)) return;

    if (MEDIA_TAGS.has(tag)) {
      if ((isRootChild || hasBlockSibling(parent, el)) && hasVisibleContent(el)) {
        emit(el);
      }
      return;
    }

    const before = units.length;
    for (const child of el.children ?? []) {
      walk(child, el, false);
    }
    if (units.length === before && hasVisibleContent(el)) {
      emit(el);
    }
  };

  for (const child of root.children ?? []) {
    walk(child, root, true);
  }
  return units;
}

function smoothstep(t) {
  const clamped = Math.max(0, Math.min(1, t));
  return clamped * clamped * (3 - 2 * clamped);
}

export function computeFocalViewportY(scrollTop, maxScroll, viewportTop, viewportHeight) {
  const topFrac = 0.08;
  const midFrac = 0.34;
  const bottomFrac = 0.88;
  const safeMax = Math.max(0, Number(maxScroll) || 0);
  const safeTop = Math.max(0, Math.min(safeMax, Number(scrollTop) || 0));

  let frac = topFrac;
  if (safeMax > 0) {
    const topRamp = Math.min(200, safeMax * 0.35);
    const bottomRamp = Math.min(260, safeMax * 0.35);
    if (topRamp > 0 && safeTop < topRamp) {
      const s = smoothstep(safeTop / topRamp);
      frac = topFrac * (1 - s) + midFrac * s;
    } else if (bottomRamp > 0 && safeTop > safeMax - bottomRamp) {
      const s = smoothstep((safeTop - (safeMax - bottomRamp)) / bottomRamp);
      frac = midFrac * (1 - s) + bottomFrac * s;
    } else {
      frac = midFrac;
    }
  }
  return (Number(viewportTop) || 0) + (Number(viewportHeight) || 0) * frac;
}

export function locateUnitAtY(units, targetY) {
  if (!Array.isArray(units) || units.length === 0) return -1;
  if (units.length === 1) return 0;

  let low = 0;
  let high = units.length - 1;
  let candidate = -1;
  let candidateRect = null;

  while (low <= high) {
    const mid = (low + high) >> 1;
    const rect = units[mid]?.getBoundingClientRect?.();
    if (!rect) return 0;
    if (rect.top <= targetY) {
      candidate = mid;
      candidateRect = rect;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  if (candidate < 0) return 0;
  if (candidateRect.bottom >= targetY || candidate + 1 >= units.length) return candidate;

  const nextRect = units[candidate + 1]?.getBoundingClientRect?.();
  if (!nextRect) return candidate;
  return (nextRect.top - targetY) < (targetY - candidateRect.bottom) ? candidate + 1 : candidate;
}

export function createSpotlightController({ article, manuscript, rootElement, onEnabledChange } = {}) {
  const state = {
    enabled: false,
    tracking: "scroll",
    pinnedScrollTop: 0,
    ignoreScrollReleaseUntil: 0,
    suspendReasons: new Set(),
    units: [],
    activeIndex: -1,
    litMap: new Map()
  };

  function isActive() {
    return state.enabled && state.suspendReasons.size === 0 && state.units.length > 1;
  }

  function clearLit() {
    for (const [el] of state.litMap) {
      el.removeAttribute?.("data-spotlight-lit");
    }
    state.litMap.clear();
  }

  function applyDomState() {
    const active = isActive();
    if (article?.dataset) article.dataset.spotlight = active ? "active" : "off";
    if (rootElement?.dataset) rootElement.dataset.spotlightActive = active ? "true" : "false";
    if (!active) clearLit();
    return active;
  }

  function applyLitForIndex(index) {
    if (!applyDomState()) return;
    if (index < 0 || index >= state.units.length) {
      clearLit();
      return;
    }

    const nextLit = new Map();
    nextLit.set(state.units[index], "primary");
    if (index > 0 && /^h[1-4]$/i.test(state.units[index - 1].tagName || "")) {
      nextLit.set(state.units[index - 1], "context");
    }

    for (const [el] of state.litMap) {
      if (!nextLit.has(el)) el.removeAttribute?.("data-spotlight-lit");
    }
    for (const [el, role] of nextLit) {
      if (state.litMap.get(el) !== role) el.setAttribute?.("data-spotlight-lit", role);
    }
    state.litMap = nextLit;
  }

  function isPinnedUnitVisible() {
    const el = state.units[state.activeIndex];
    if (!el || !el.isConnected) return false;
    const rect = el.getBoundingClientRect?.();
    const view = manuscript?.getBoundingClientRect?.();
    if (!rect || !view) return true;
    const viewTop = view.top;
    const fallbackHeight = manuscript?.clientHeight || (typeof window !== "undefined" ? window.innerHeight : 800) || 800;
    const viewBottom = view.bottom > view.top ? view.bottom : viewTop + fallbackHeight;
    return rect.bottom > viewTop && rect.top < viewBottom;
  }

  function resolveScrollFocus() {
    if (!applyDomState()) return;
    const viewRect = manuscript?.getBoundingClientRect?.();
    const viewportTop = viewRect ? viewRect.top : 0;
    const fallbackHeight = (typeof window !== "undefined" ? window.innerHeight : 800) || 800;
    const viewportHeight = (manuscript?.clientHeight > 0 ? manuscript.clientHeight : viewRect?.height) || fallbackHeight;
    const scrollTop = manuscript?.scrollTop || 0;
    const scrollHeight = manuscript?.scrollHeight || viewportHeight;
    const maxScroll = Math.max(0, scrollHeight - viewportHeight);
    const focalY = computeFocalViewportY(scrollTop, maxScroll, viewportTop, viewportHeight);
    const idx = locateUnitAtY(state.units, focalY);
    state.activeIndex = idx >= 0 ? idx : 0;
    applyLitForIndex(state.activeIndex);
  }

  function findUnitIndexForElement(el) {
    if (!el || state.units.length === 0) return -1;
    const unit = el.closest?.("[data-spotlight-unit]") ?? null;
    if (unit) {
      const idx = state.units.indexOf(unit);
      if (idx >= 0) return idx;
    }
    for (let i = 0; i < state.units.length; i++) {
      if (el.contains?.(state.units[i])) return i;
    }
    return -1;
  }

  function setEnabled(nextEnabled, { notify = false } = {}) {
    const next = Boolean(nextEnabled);
    if (state.enabled === next) {
      applyDomState();
      return state.enabled;
    }
    state.enabled = next;
    state.tracking = "scroll";
    state.ignoreScrollReleaseUntil = 0;
    if (next) {
      if (state.units.length === 0 && article?.children?.length > 0 && !state.suspendReasons.has("exempt")) {
        state.units = collectSpotlightUnits(article);
      }
      if (isActive()) resolveScrollFocus();
      else applyDomState();
    } else {
      state.activeIndex = -1;
      applyDomState();
    }
    if (notify) onEnabledChange?.(state.enabled);
    return state.enabled;
  }

  function toggle({ notify = true } = {}) {
    return setEnabled(!state.enabled, { notify });
  }

  function suspend(reason) {
    if (!reason) return;
    state.suspendReasons.add(reason);
    applyDomState();
  }

  function unsuspend(reason, { resetPin = false } = {}) {
    if (!reason || !state.suspendReasons.delete(reason)) return;
    if (resetPin) state.tracking = "scroll";
    if (!isActive()) {
      applyDomState();
      return;
    }
    if (state.tracking === "pinned" && isPinnedUnitVisible()) {
      applyLitForIndex(state.activeIndex);
    } else {
      state.tracking = "scroll";
      resolveScrollFocus();
    }
  }

  function clear() {
    clearLit();
    clearUnitAttributes(article);
    state.units = [];
    state.activeIndex = -1;
    state.tracking = "scroll";
    state.pinnedScrollTop = 0;
    state.ignoreScrollReleaseUntil = 0;
    applyDomState();
  }

  function sync({ exempt, preferredElement = null, resetPin = false } = {}) {
    const prevPinnedEl = state.tracking === "pinned" && !resetPin
      ? state.units[state.activeIndex] ?? null
      : null;

    if (typeof exempt === "boolean") {
      if (exempt) state.suspendReasons.add("exempt");
      else state.suspendReasons.delete("exempt");
    }

    clearLit();
    if (state.suspendReasons.has("exempt")) {
      clearUnitAttributes(article);
      state.units = [];
    } else {
      state.units = collectSpotlightUnits(article);
    }

    if (!isActive()) {
      state.activeIndex = -1;
      if (resetPin || state.units.length <= 1) state.tracking = "scroll";
      applyDomState();
      return;
    }

    if (prevPinnedEl) {
      const retainedIdx = state.units.indexOf(prevPinnedEl);
      if (retainedIdx >= 0) {
        state.activeIndex = retainedIdx;
        applyLitForIndex(retainedIdx);
        return;
      }
      const fallbackIdx = findUnitIndexForElement(preferredElement);
      if (fallbackIdx >= 0) {
        state.activeIndex = fallbackIdx;
        state.pinnedScrollTop = manuscript?.scrollTop || 0;
        applyLitForIndex(fallbackIdx);
        return;
      }
    }

    state.tracking = "scroll";
    resolveScrollFocus();
  }

  function focusElement(el, { pin = true, scrollGraceMs = DEFAULT_SCROLL_GRACE_MS } = {}) {
    if (!el || !isActive()) return false;
    const idx = findUnitIndexForElement(el);
    if (idx < 0) return false;
    state.activeIndex = idx;
    if (pin) {
      state.tracking = "pinned";
      state.pinnedScrollTop = manuscript?.scrollTop || 0;
      state.ignoreScrollReleaseUntil = scrollGraceMs > 0 ? nowMs() + scrollGraceMs : 0;
    }
    applyLitForIndex(idx);
    return true;
  }

  function step(delta) {
    if (!isActive() || !delta) return false;
    const dir = delta > 0 ? 1 : -1;
    if (state.activeIndex >= 0 && state.activeIndex < state.units.length) {
      const current = state.units[state.activeIndex];
      const rect = current?.getBoundingClientRect?.();
      const view = manuscript?.getBoundingClientRect?.();
      const viewTop = view ? view.top : 0;
      const fallbackHeight = (typeof window !== "undefined" ? window.innerHeight : 800) || 800;
      const viewHeight = (manuscript?.clientHeight > 0 ? manuscript.clientHeight : view?.height) || fallbackHeight;
      const viewBottom = view && view.bottom > view.top ? view.bottom : viewTop + viewHeight;
      if (rect && rect.height > viewHeight * 0.85) {
        if ((dir > 0 && rect.bottom > viewBottom + 24) || (dir < 0 && rect.top < viewTop - 24)) {
          state.tracking = "pinned";
          state.pinnedScrollTop = manuscript?.scrollTop || 0;
          return false;
        }
      }
      if ((dir < 0 && state.activeIndex === 0) || (dir > 0 && state.activeIndex === state.units.length - 1)) {
        return false;
      }
    }
    const nextIndex = (state.activeIndex < 0 || state.activeIndex >= state.units.length)
      ? (dir > 0 ? 0 : state.units.length - 1)
      : Math.max(0, Math.min(state.units.length - 1, state.activeIndex + dir));
    const target = state.units[nextIndex];
    if (!target) return false;

    const prefersReducedMotion = Boolean(
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches
    );
    state.activeIndex = nextIndex;
    state.tracking = "pinned";
    state.pinnedScrollTop = manuscript?.scrollTop || 0;
    state.ignoreScrollReleaseUntil = nowMs() + DEFAULT_SCROLL_GRACE_MS;
    applyLitForIndex(nextIndex);
    target.scrollIntoView?.({
      behavior: prefersReducedMotion ? "auto" : "smooth",
      block: "center"
    });
    return true;
  }

  function onScroll() {
    if (!isActive()) return;
    const currentTop = manuscript?.scrollTop || 0;
    if (state.tracking === "pinned") {
      if (nowMs() < state.ignoreScrollReleaseUntil) {
        state.pinnedScrollTop = currentTop;
        return;
      }
      if (Math.abs(currentTop - state.pinnedScrollTop) <= PIN_RELEASE_DISTANCE && isPinnedUnitVisible()) {
        return;
      }
      state.tracking = "scroll";
      state.ignoreScrollReleaseUntil = 0;
    }
    resolveScrollFocus();
  }

  function onArticleClick(event) {
    if (!isActive() || event?.defaultPrevented) return;
    const sel = typeof window !== "undefined" && typeof window.getSelection === "function"
      ? window.getSelection()
      : null;
    if (sel && !sel.isCollapsed && String(sel.toString?.() ?? "").trim().length > 0) return;
    if (event.target?.closest?.(INTERACTIVE_SELECTOR)) return;

    const unit = event.target?.closest?.("[data-spotlight-unit]");
    if (!unit || !article?.contains?.(unit)) return;
    const idx = state.units.indexOf(unit);
    if (idx < 0) return;

    state.activeIndex = idx;
    state.tracking = "pinned";
    state.pinnedScrollTop = manuscript?.scrollTop || 0;
    state.ignoreScrollReleaseUntil = 0;
    applyLitForIndex(idx);
  }

  function onUserScrollInput() {
    if (state.ignoreScrollReleaseUntil > 0) {
      state.ignoreScrollReleaseUntil = 0;
      state.pinnedScrollTop = manuscript?.scrollTop || 0;
    }
  }

  const clickTarget = manuscript || article;
  clickTarget?.addEventListener?.("click", onArticleClick);
  manuscript?.addEventListener?.("wheel", onUserScrollInput, { passive: true });
  manuscript?.addEventListener?.("touchstart", onUserScrollInput, { passive: true });
  applyDomState();

  return {
    isEnabled: () => state.enabled,
    isActive,
    getState: () => ({
      enabled: state.enabled,
      active: isActive(),
      tracking: state.tracking,
      pinnedScrollTop: state.pinnedScrollTop,
      ignoreScrollReleaseUntil: state.ignoreScrollReleaseUntil,
      suspendReasons: new Set(state.suspendReasons),
      unitCount: state.units.length,
      activeIndex: state.activeIndex
    }),
    setEnabled,
    toggle,
    suspend,
    unsuspend,
    sync,
    clear,
    onScroll,
    step,
    focusElement,
    destroy() {
      clickTarget?.removeEventListener?.("click", onArticleClick);
      manuscript?.removeEventListener?.("wheel", onUserScrollInput);
      manuscript?.removeEventListener?.("touchstart", onUserScrollInput);
      clear();
    }
  };
}
