import { useEffect, useRef, useMemo } from 'react';
export { EMAIL_SANITIZE_POLICY, sanitizeMessageHtml, emailCsp, EMAIL_BASE_TAG, buildSrcDoc } from './messageBodySecurity.ts';
import { sanitizeMessageHtml, buildSrcDoc, escapeMessageText } from './messageBodySecurity.ts';
import { installMessageQuoteFolding } from './messageQuoteFolding.ts';
import { createScrollContainerExpander, scheduleInitialLayoutReady, measureMessageFrameHeight, fitMessageFrameToWidth } from './messageBodyLayout.ts';
import { useStore } from '../store/index.ts';
import { getEmailSurface } from '../themes.ts';

/**
 * SafeMessageFrame — shared production HTML body renderer using a sandboxed iframe.
 *
 * Both single-message and conversation reader modes use this component so they have an
 * IDENTICAL security model:
 *   - sandboxed iframe (allow-same-origin only — NO allow-scripts)
 *   - CSP via meta tag (default-src 'none', no remote resources unless explicitly enabled)
 *   - DOMPurify sanitization with EMAIL_SANITIZE_POLICY
 *   - <base target="_blank" rel="noopener noreferrer">
 *   - remote-image blocking (default), with opt-in for allow-listed senders
 *   - CID references preserved (backend resolves to attachment content)
 *   - auto-height sizing to content
 *   - Gmail-style shrink-to-fit: a body still wider than the frame after the
 *     srcDoc reflow pass is scaled down so no horizontal scrolling is needed;
 *     documentLayout frames (docx previews) keep their natural width
 *
 * The iframe has NO allow-scripts, so even if an attacker injects <script>,
 * event handlers, javascript: URIs, or SVG tricks, they cannot execute.
 * CSS external URLs are blocked by CSP + regex sanitization.
 * iframe/object/embed/form are stripped by DOMPurify FORBID_TAGS.
 */
/** The props of the sandboxed message-body frame. */
interface MessageBodyRendererProps {
  html?: string;
  text?: string;
  remoteImages?: boolean;
  blockAllNetwork?: boolean;
  documentLayout?: boolean;
  quoteFolding?: boolean;
  onQuoteDetected?: ((detected: boolean) => void) | null;
  onHeightChange?: ((height: number) => void) | null;
  onInitialLayoutReady?: ((height: number) => void) | null;
  iframeRef?: { current: HTMLIFrameElement | null } | null;
  onLoad?: (() => void) | null;
  title?: string;
  showQuotedTextLabel?: string;
  hideQuotedTextLabel?: string;
  style?: React.CSSProperties | null;
  onContextMenu?: ((position: { x: number; y: number; selectedText: string }) => void) | null;
  onOpenLink?: ((url: string) => void) | null;
  onFrameKeyDown?: ((event: KeyboardEvent) => void) | null;
}


export default function MessageBodyRenderer({ html = '', text = '', remoteImages = false, blockAllNetwork = false, documentLayout = false, quoteFolding = true, onQuoteDetected = null, onHeightChange = null, onInitialLayoutReady = null, iframeRef: externalIframeRef = null, onLoad = null, title = 'Message body', showQuotedTextLabel = 'Show quoted text', hideQuotedTextLabel = 'Hide quoted text', style: frameStyle = null, onContextMenu = null, onOpenLink = null, onFrameKeyDown = null }: MessageBodyRendererProps) {
  const internalIframeRef = useRef<HTMLIFrameElement | null>(null);
  const iframeRef = externalIframeRef || internalIframeRef;

  // The active theme, so the frame's own document can declare a matching surface.
  // Subscribing here (rather than at each call site) keeps message bodies, calendar
  // descriptions and every future embed on the same contract.
  const theme = useStore((state: { theme: string }) => state.theme);

  const srcDoc = useMemo(() => {
    // The surface decides the canvas; its tone also tells the sanitiser whether the
    // message has to be adapted to a dark canvas before it is written into the frame.
    const surface = documentLayout ? { tone: 'light' } : getEmailSurface(theme);
    const content = html
      ? sanitizeMessageHtml(html, { remoteImages, tone: surface?.tone, blockAllNetwork, documentLayout })
      : `<pre data-mailflow-plain-text="true">${escapeMessageText(text)}</pre>`;
    return buildSrcDoc(content, { remoteImages, surface, blockAllNetwork, documentLayout });
  }, [html, text, remoteImages, theme, blockAllNetwork, documentLayout]);

  // Auto-height: measure the iframe content and set the iframe height
  // so no internal scrollbar appears (same approach as MessagePane).
  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe || !srcDoc) return;

    let initialLayoutReported = false;
    let cancelInitialLayout: (() => void) | null = null;
    const measure = () => {
      try {
        const doc = iframe.contentDocument;
        if (!doc?.body) return;
        // Do not include documentElement.scrollHeight: once the iframe has grown, that
        // value is at least the old iframe viewport height and prevents a later quote
        // collapse from shrinking the frame. Resetting to a natural viewport before
        // reading body.scrollHeight makes H3 reflect the currently visible DOM.
        // Fit before measuring so the reported height matches the scaled
        // content: a shrunken email must not leave empty space below it.
        const fitScale = fitMessageFrameToWidth(iframe, !documentLayout);
        const contentHeight = measureMessageFrameHeight(iframe, fitScale);
        if (contentHeight === null) return;
        onHeightChange?.(contentHeight);
        if (!initialLayoutReported) {
          // The iframe height participates in its parent reader's scroll range on
          // the following paint. Wait an additional frame so the parent card's
          // scrollHeight reflects that committed height before final alignment.
          cancelInitialLayout?.();
          cancelInitialLayout = scheduleInitialLayoutReady(() => {
            initialLayoutReported = true;
            cancelInitialLayout = null;
            onInitialLayoutReady?.(contentHeight);
          });
        }
      } catch {
        // Cross-origin or not yet loaded — leave default height.
      }
    };
    const install = () => {
      const doc = iframe.contentDocument;
      if (!doc) return;
      const expander = createScrollContainerExpander(doc);
      let quoteResult = { count: 0 };
      let measureFrame: number | null = null;
      let observer: ResizeObserver | null = null;
      let lastObservedSignature = '';
      const contentSignature = () => `${doc.documentElement?.scrollHeight ?? 0}:${doc.documentElement?.scrollWidth ?? 0}:${doc.documentElement?.clientWidth ?? 0}:${doc.body?.clientWidth ?? 0}`;
      const measureExpanded = () => {
        measureFrame = null;
        // Measuring writes inline styles, and an observer notification for
        // those writes would schedule the next measure; disconnect for the pass.
        observer?.disconnect();
        // Restore scroll containers to their natural state FIRST so that after a
        // quote collapse the iframe SHRINKS. Without this, the height overrides
        // applied during expand persist and the card retains ~2900px of empty space.
        expander.restore();
        expander.expand();
        measure();
        lastObservedSignature = contentSignature();
        // Observe both the body and the root: the body tracks the layout
        // viewport used by the fit calculation, the root catches document-level
        // growth (e.g. a long email) that does not resize the body box.
        if (observer) {
          if (doc.body) observer.observe(doc.body);
          if (doc.documentElement) observer.observe(doc.documentElement);
        }
      };
      // Image loads, quote toggles and resize notifications arrive in bursts;
      // coalesce them into one measurement per animation frame.
      const scheduleMeasure = () => {
        if (measureFrame !== null) return;
        measureFrame = requestAnimationFrame(measureExpanded);
      };
      if (quoteFolding) {
        quoteResult = installMessageQuoteFolding(doc, {
          showLabel: showQuotedTextLabel,
          hideLabel: hideQuotedTextLabel,
          onChange: scheduleMeasure,
        });
      }
      onQuoteDetected?.(quoteResult.count > 0);
      const images = [...doc.images];
      const onDocumentClick = (event: MouseEvent) => {
        // Elements from an iframe belong to its realm, so they are not instances of
        // the parent document's Element/HTMLAnchorElement constructors.
        const FrameElement = doc.defaultView?.Element;
        if (!FrameElement || !(event.target instanceof FrameElement)) return;
        const anchor = event.target.closest('a[href]');
        if (!anchor) return;
        const raw = anchor.getAttribute('href') || '';
        let url: URL;
        try { url = new URL(raw, window.location.href); } catch { event.preventDefault(); return; }
        if (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'mailto:') {
          event.preventDefault();
          // The body is sandboxed, so opening from its own browsing context can be
          // blocked. Hand the user gesture to the top-level Inboxora document instead.
          if (onOpenLink) onOpenLink(url.href);
          else window.open(url.href, '_blank', 'noopener,noreferrer');
        } else event.preventDefault();
      };
      const onDocumentContextMenu = (event: MouseEvent) => {
        if (onContextMenu === null) return;
        // Long-press selection and the platform copy menu are more useful on touch
        // devices than a desktop action menu. Keep the browser's native affordance.
        if (doc.defaultView?.matchMedia('(pointer: coarse)').matches) return;
        const selectionObject = doc.getSelection();
        const selection = selectionObject === null ? '' : selectionObject.toString();
        // Always suppress the browser menu on desktop, including on links and images.
        // The same Inboxora menu is then available wherever the user right-clicks.
        event.preventDefault();
        const rect = iframe.getBoundingClientRect();
        onContextMenu({ x: rect.left + (Number.isFinite(event.clientX) ? event.clientX * rect.width / (iframe.offsetWidth || 1) : 0), y: rect.top + (Number.isFinite(event.clientY) ? event.clientY * rect.height / (iframe.offsetHeight || 1) : 0), selectedText: selection });
      };
      doc.addEventListener('click', onDocumentClick);
      doc.addEventListener('contextmenu', onDocumentContextMenu);
      for (const image of images) {
        image.addEventListener('load', scheduleMeasure);
        image.addEventListener('error', scheduleMeasure);
      }
      if (typeof ResizeObserver !== 'undefined' && doc.documentElement) {
        // Observe the layout root and the body: the fit pass transforms the body,
        // while the root's box tracks every content reflow. Re-observing after a
        // measure echoes the current size once; the signature check ignores that
        // echo so the observer cannot drive itself in a loop.
        observer = new ResizeObserver(() => {
          if (contentSignature() === lastObservedSignature) return;
          scheduleMeasure();
        });
        if (doc.body) observer.observe(doc.body);
        observer.observe(doc.documentElement);
        lastObservedSignature = contentSignature();
      }
      const onKeyDown = (event: KeyboardEvent) => onFrameKeyDown?.(event);
      doc.addEventListener('keydown', onKeyDown);
      // The first pass stays synchronous so the initial height is available to
      // onLoad, exactly as it was before the batching.
      measureExpanded();
      onLoad?.();
      return () => {
        if (measureFrame !== null) cancelAnimationFrame(measureFrame);
        doc.removeEventListener('keydown', onKeyDown);
        doc.removeEventListener('click', onDocumentClick);
        doc.removeEventListener('contextmenu', onDocumentContextMenu);
        for (const image of images) {
          image.removeEventListener('load', scheduleMeasure);
          image.removeEventListener('error', scheduleMeasure);
        }
        observer?.disconnect();
        expander.restore();
      };
    };
    let cleanup: (() => void) | null = null;
    const onLoaded = () => { cleanup?.(); cleanup = install() || null; };
    iframe.addEventListener('load', onLoaded);
    if (iframe.contentDocument?.readyState === 'complete') onLoaded();
    return () => {
      cleanup?.();
      cancelInitialLayout?.();
      iframe.removeEventListener('load', onLoaded);
    };
  }, [srcDoc, remoteImages, quoteFolding, showQuotedTextLabel, hideQuotedTextLabel, onQuoteDetected, onHeightChange, onInitialLayoutReady, onLoad, onContextMenu, onOpenLink, onFrameKeyDown, iframeRef, documentLayout]);


  return (
    <iframe
      ref={iframeRef}
      srcDoc={srcDoc}
      title={title}
      sandbox="allow-same-origin"
      loading="lazy"
      style={{
        width: '100%',
        height: '300px',
        border: 'none',
        display: 'block',
        background: 'transparent',
        ...frameStyle,
      }}
      // Prevent the iframe from being a drag/drop target for external content.
      onDragStart={ (e: React.DragEvent) => e.preventDefault()}
    />
  );
}
