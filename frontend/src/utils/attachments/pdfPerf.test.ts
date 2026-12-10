import test from 'node:test';
import assert from 'node:assert/strict';
import { inPageWindow, pageWindow } from './pdfWindow.ts';
import { searchPdfPages, type PdfSearchSource } from './pdfSearch.ts';

test('the PDF page list keeps only a window around the current page', () => {
  assert.deepEqual(pageWindow(1, 2000), { start: 1, end: 3 });
  assert.deepEqual(pageWindow(1000, 2000), { start: 998, end: 1002 });
  assert.deepEqual(pageWindow(2000, 2000), { start: 1998, end: 2000 });
  assert.deepEqual(pageWindow(1, 1), { start: 1, end: 1 });
  const around1000 = pageWindow(1000, 2000);
  assert.equal(inPageWindow(997, around1000), false);
  assert.equal(inPageWindow(998, around1000), true);
  assert.equal(inPageWindow(1002, around1000), true);
  assert.equal(inPageWindow(1003, around1000), false);
});

function source(pages: number): PdfSearchSource {
  return {
    numPages: pages,
    async getPage(number) {
      return { async getTextContent() { return { items: [{ str: `page ${number} needle`, hasEOL: true }] }; } };
    },
  };
}

test('PDF search yields to the main thread in bounded batches', async () => {
  let yields = 0;
  const found = await searchPdfPages(source(25), 'needle', { yieldToMain: async () => { yields += 1; } });
  assert.equal(found.length, 25);
  assert.equal(found[0].page, 1);
  assert.ok(yields >= 5, `expected at least one yield per five pages, got ${yields}`);
});

test('PDF search stops when the preview is replaced', async () => {
  let pages = 0; let yields = 0;
  const base = source(2000);
  const tracked: PdfSearchSource = { numPages: 2000, async getPage(number) { pages += 1; return base.getPage(number); } };
  const found = await searchPdfPages(tracked, 'needle', { isActive: () => pages < 7, yieldToMain: async () => { yields += 1; } });
  assert.ok(found.length <= 7);
  assert.equal(yields, 1);
});

test('PDF search keeps its character budget', async () => {
  await assert.rejects(searchPdfPages(source(10), 'needle', { characterLimit: 8, yieldToMain: async () => {} }), /LIMIT/);
});
