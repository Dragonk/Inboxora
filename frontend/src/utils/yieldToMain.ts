/**
 * Yield one macrotask so the browser can paint and handle input between long
 * synchronous batches (PDF search, DOCX package cleaning, print rasterization).
 */
export function yieldToMain(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0));
}
