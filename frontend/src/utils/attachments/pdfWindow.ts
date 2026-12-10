/** Half-open by design: only the pages around the current one stay mounted. */
export function pageWindow(current: number, total: number, radius = 2): { start: number; end: number } {
  const start = Math.max(1, Math.min(total, current) - radius);
  const end = Math.min(total, Math.max(1, Math.min(total, current) + radius));
  return { start, end };
}

/** Whether a page must render a real <PdfPage> instead of a geometry placeholder. */
export function inPageWindow(number: number, window: { start: number; end: number }): boolean {
  return number >= window.start && number <= window.end;
}
