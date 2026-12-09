/** The inline declarations an expanded scroll container had before expansion. */
export interface ScrollContainerStyleSnapshot {
  overflowY: string;
  overflowYPriority: string;
  height: string;
  heightPriority: string;
  maxHeight: string;
  maxHeightPriority: string;
}

/** Stateful, reusable scroll-container expansion for one frame document. */
export interface ScrollContainerExpander {
  readonly expanded: Map<HTMLElement, ScrollContainerStyleSnapshot>;
  expand(): void;
  restore(): void;
}

/**
 * Neutralizes sender-created nested scroll containers (`overflow: auto/scroll`
 * plus a fixed height) so the reader, not an inner block, owns scrolling.
 *
 * The old walk interleaved `getComputedStyle`/`scrollHeight` reads with inline
 * style writes for every element in reverse document order: each write
 * invalidated layout and the next read forced it again. The result only
 * depends on ancestor/descendant order, never on sibling order, so the walk is
 * now done level by level, deepest first:
 *
 *   - one read phase per level (computed style plus layout metrics, no writes),
 *   - one write phase per level, using the height read in that phase.
 *
 * Every descendant level is fully processed before its ancestors are read, so
 * an outer container still sees the expanded children exactly as before, and
 * a whole level costs one forced layout instead of one per element.
 */
export function createScrollContainerExpander(doc: Document, root: Element | null = doc.documentElement, { includeRoot = true }: { includeRoot?: boolean } = {}): ScrollContainerExpander {
  const expanded = new Map<HTMLElement, ScrollContainerStyleSnapshot>();

  const snapshot = (element: HTMLElement): ScrollContainerStyleSnapshot => ({
    overflowY: element.style.getPropertyValue('overflow-y'),
    overflowYPriority: element.style.getPropertyPriority('overflow-y'),
    height: element.style.getPropertyValue('height'),
    heightPriority: element.style.getPropertyPriority('height'),
    maxHeight: element.style.getPropertyValue('max-height'),
    maxHeightPriority: element.style.getPropertyPriority('max-height'),
  });

  const restore = () => {
    for (const [element, previous] of expanded) {
      for (const [name, value, priority] of [
        ['overflow-y', previous.overflowY, previous.overflowYPriority],
        ['height', previous.height, previous.heightPriority],
        ['max-height', previous.maxHeight, previous.maxHeightPriority],
      ] as const) {
        if (value) element.style.setProperty(name, value, priority);
        else element.style.removeProperty(name);
      }
    }
    expanded.clear();
  };

  const expand = () => {
    const view = doc.defaultView;
    const start = root;
    if (!view || !start) return;
    // Breadth-first levels, so a level is always processed after all of its
    // descendants without ever walking a parent chain again.
    const levels: Element[][] = [];
    let current: Element[] = includeRoot ? [start] : [...start.children];
    while (current.length) {
      levels.push(current);
      const next: Element[] = [];
      for (const element of current) for (const child of element.children) next.push(child);
      current = next;
    }
    for (let depth = levels.length - 1; depth >= 0; depth -= 1) {
      const candidates: Array<{ element: HTMLElement; contentHeight: number }> = [];
      for (const node of levels[depth]) {
        const element = node as HTMLElement;
        const style = view.getComputedStyle(element);
        const contentHeight = element.scrollHeight;
        const clientHeight = element.clientHeight;
        // SVG and other non-box elements have no layout metrics; the old walk
        // compared them as NaN and skipped them, which this keeps.
        if (typeof contentHeight !== 'number' || typeof clientHeight !== 'number') continue;
        const overflows = contentHeight > clientHeight + 2;
        const isScroll = (style.overflowY === 'auto' || style.overflowY === 'scroll') && overflows;
        const grewAfterExpansion = expanded.has(element) && overflows;
        if (isScroll || grewAfterExpansion) candidates.push({ element, contentHeight });
      }
      // Writes only: the captured height cannot change from the writes below,
      // because no element on this level is an ancestor of another.
      for (const { element, contentHeight } of candidates) {
        if (!expanded.has(element)) expanded.set(element, snapshot(element));
        element.style.setProperty('overflow-y', 'hidden', 'important');
        element.style.setProperty('max-height', 'none', 'important');
        element.style.setProperty('height', `${contentHeight}px`, 'important');
      }
    }
  };

  return { expanded, expand, restore };
}

export function scheduleInitialLayoutReady(
  onReady: (value?: number) => void,
  requestFrame: (cb: FrameRequestCallback) => number = requestAnimationFrame,
  cancelFrame: (id: number) => void = cancelAnimationFrame,
) {
  let cancelled = false;
  const pendingFrames = new Set<number>();
  const outerFrame = requestFrame(() => {
    pendingFrames.delete(outerFrame);
    if (cancelled) return;
    const innerFrame = requestFrame(() => {
      pendingFrames.delete(innerFrame);
      if (!cancelled) onReady();
    });
    pendingFrames.add(innerFrame);
    if (cancelled) {
      pendingFrames.delete(innerFrame);
      cancelFrame(innerFrame);
    }
  });
  pendingFrames.add(outerFrame);

  return () => {
    cancelled = true;
    for (const frame of pendingFrames) cancelFrame(frame);
    pendingFrames.clear();
  };
}


/** A temporary measurement must not shrink the outer scrollable reader.
 *
 * `scale` is the fit-to-width factor last returned by fitMessageFrameToWidth: the
 * frame height must expose the visually scaled content, not the unscaled layout,
 * so a shrunken email never leaves a block of empty space below it.
 */
export function measureMessageFrameHeight(iframe: HTMLIFrameElement, scale = 1): number | null {
  const body = iframe.contentDocument?.body;
  if (!body) return null;
  const holder = iframe.parentElement;
  const saved = holder?.style.getPropertyValue('min-height') ?? '';
  const priority = holder?.style.getPropertyPriority('min-height') ?? '';
  const previousHeight = iframe.style.height;
  if (holder) holder.style.setProperty('min-height', `${holder.getBoundingClientRect().height}px`, 'important');
  try {
    iframe.style.height = '0px';
    const effectiveScale = scale > 0 && scale <= 1 ? scale : 1;
    // A scaled body is by definition real content, so it gets its exact visual
    // height; the 300px floor only guards unscaled measurements from collapsing
    // to zero and would leave a gap below a short but wide email.
    const height = effectiveScale < 1 ? Math.round((body.scrollHeight || 0) * effectiveScale) : Math.max(300, body.scrollHeight || 0);
    iframe.style.height = `${height}px`;
    return height;
  } catch (error) {
    iframe.style.height = previousHeight;
    throw error;
  } finally {
    if (holder) {
      if (saved) holder.style.setProperty('min-height', saved, priority);
      else holder.style.removeProperty('min-height');
    }
  }
}

// Marker attribute recording the applied fit-to-width state plus the body own
// inline transform declarations, so a later pass can restore the email exactly.
// The state is recorded on every successful pass, including bodies left at their
// natural size, because the next pass needs to know which widths the current
// state was derived from.
const FIT_MARKER = 'data-mailflow-fit-scale';

interface SavedFitTransform {
  scale: number;
  transform: string;
  transformPriority: string;
  origin: string;
  originPriority: string;
  // Content width the recorded state was derived from. Null in the first
  // marker format, which could not tell a zoom from a genuine reflow.
  contentWidth: number | null;
  // Frame viewport width the recorded state was derived from.
  fitViewportWidth: number | null;
}

function readSavedFit(body: HTMLElement): SavedFitTransform | null {
  const raw = body.getAttribute(FIT_MARKER);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SavedFitTransform>;
    if (typeof parsed.scale !== 'number' || !Number.isFinite(parsed.scale) || parsed.scale <= 0 || parsed.scale > 1) return null;
    const recordedWidth = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
    return {
      scale: parsed.scale,
      transform: typeof parsed.transform === 'string' ? parsed.transform : '',
      transformPriority: typeof parsed.transformPriority === 'string' ? parsed.transformPriority : '',
      origin: typeof parsed.origin === 'string' ? parsed.origin : '',
      originPriority: typeof parsed.originPriority === 'string' ? parsed.originPriority : '',
      contentWidth: recordedWidth(parsed.contentWidth),
      fitViewportWidth: recordedWidth(parsed.fitViewportWidth),
    };
  } catch {
    return null;
  }
}

function restoreSavedFit(body: HTMLElement, saved: SavedFitTransform): void {
  if (saved.transform) body.style.setProperty('transform', saved.transform, saved.transformPriority);
  else body.style.removeProperty('transform');
  if (saved.origin) body.style.setProperty('transform-origin', saved.origin, saved.originPriority);
  else body.style.removeProperty('transform-origin');
  body.removeAttribute(FIT_MARKER);
}

// Applies the recorded state: a real shrink gets the transform, a body at its
// natural size is left untouched apart from the bookkeeping marker.
function recordFitState(body: HTMLElement, saved: SavedFitTransform): void {
  if (saved.scale < 1) {
    body.style.setProperty('transform', `scale(${Math.round(saved.scale * 10000) / 10000})`, 'important');
    body.style.setProperty('transform-origin', 'top left', 'important');
  }
  body.setAttribute(FIT_MARKER, JSON.stringify(saved));
}

/**
 * Gmail-style shrink-to-fit for email bodies laid out wider than the frame.
 * The frame keeps its fluid width and the srcDoc CSS first gives the email a
 * chance to reflow (fluid widths, wrapping, narrow-viewport table
 * normalisation). Whatever still overflows — legacy newsletters with
 * hard-coded table-cell widths — is scaled down by a transform on the body so
 * the whole message is visible without horizontal scrolling. The scale is
 * never larger than 1: an email that fits keeps its natural size.
 *
 * The transform is applied to the frame body from the parent document (the
 * frame is sandboxed without allow-scripts), and any previous fit is rolled
 * back before measuring because a scaled-down body can report the viewport as
 * its scrollable width, hiding the real overflow. Returns the applied scale
 * (1 means the body is at its natural size).
 *
 * The pass never cancels a reader's pinch zoom: pinch zooming the Android
 * WebView reflows the layout, shrinking the CSS-pixel width of the frame while
 * fixed-width content keeps its size, and recomputing the fit at that smaller
 * width would scale the body right back down to the shrunk viewport — the
 * gesture would visibly do nothing. A viewport that shrank over unchanged
 * content therefore keeps the recorded state, so the zoomed email pans
 * inside the frame (its html element scrolls horizontally) until the
 * viewport grows again or the content itself changes; both re-derive the
 * state from scratch.
 */
export function fitMessageFrameToWidth(iframe: HTMLIFrameElement, enabled = true): number {
  const doc = iframe.contentDocument;
  const body = doc?.body;
  const root = doc?.documentElement;
  if (!doc || !body || !root || !enabled) return 1;
  const viewportWidth = root.clientWidth || iframe.clientWidth;
  // A collapsed or not-yet-laid-out frame cannot be fitted meaningfully;
  // leave its content at the natural size until a real measurement arrives.
  if (viewportWidth < 20) return 1;

  const previous = readSavedFit(body);
  if (previous) restoreSavedFit(body, previous);

  const contentWidth = Math.max(body.scrollWidth, root.scrollWidth);

  // Zoom-in: the viewport shrank over unchanged content, so keep the recorded
  // state (fit or natural size) and let the zoomed email pan. A repeated pass
  // at the same shrunk width (a height-only ResizeObserver callback, the
  // iframe height measure itself, a resize at gesture end) must keep the state
  // too, so recomputing there cannot snap the body back mid-zoom. The anchor
  // never drifts upward: it keeps the smaller of the two widths.
  if (previous
    && previous.contentWidth !== null
    && previous.fitViewportWidth !== null
    && Math.abs(previous.contentWidth - contentWidth) <= 1
    && viewportWidth <= previous.fitViewportWidth + 1) {
    recordFitState(body, { ...previous, fitViewportWidth: Math.min(viewportWidth, previous.fitViewportWidth) });
    return previous.scale;
  }

  const captureOwnTransform = () => ({
    transform: body.style.getPropertyValue('transform'),
    transformPriority: body.style.getPropertyPriority('transform'),
    origin: body.style.getPropertyValue('transform-origin'),
    originPriority: body.style.getPropertyPriority('transform-origin'),
  });

  if (contentWidth <= viewportWidth + 1) {
    // The email reflowed into the frame; record the natural state so a later
    // zoom step is recognised as a viewport shrink over unchanged content.
    recordFitState(body, { scale: 1, ...captureOwnTransform(), contentWidth, fitViewportWidth: viewportWidth });
    return 1;
  }

  const scale = Math.min(1, viewportWidth / contentWidth);
  recordFitState(body, { scale, ...captureOwnTransform(), contentWidth, fitViewportWidth: viewportWidth });
  return scale;
}
