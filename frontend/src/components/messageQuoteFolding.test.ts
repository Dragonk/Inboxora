import 'global-jsdom/register';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  elementTextLines,
  installMessageQuoteFolding,
  plainTextBoundary,
  startsWithForwardMarker,
  startsWithReplyMarker,
} from './messageQuoteFolding.ts';

const normalizedLines = (value: unknown = ''): string[] => String(value)
  .replace(/\u00a0/g, ' ')
  .replace(/\r\n?/g, '\n')
  .split('\n')
  .map(line => line.replace(/[\t ]+/g, ' ').trim())
  .filter(Boolean);

const dom = (html: string): Document => {
  document.body.innerHTML = html;
  return document;
};

// ── The pre-optimization folding heuristics, kept as the reference result ────
// Every check materialized textContent for the whole subtree.

const legacyUniqueTopLevel = <T extends Element>(elements: T[]): T[] => {
  const ordered = [...new Set(elements)].filter(Boolean);
  return ordered.filter(element => !ordered.some(other => other !== element && other.contains(element)));
};

const legacyQuoteElements = (doc: Document): HTMLElement[] => {
  const explicit = [...doc.querySelectorAll<HTMLElement>([
    '.gmail_quote', '.gmail_quote_container', '.moz-quote-container', '.yahoo_quoted',
    'blockquote[type="cite"]', '#divRplyFwdMsg', '.OutlookMessageHeader',
  ].join(','))];
  const marked = [...doc.querySelectorAll<HTMLElement>('blockquote')].filter(element => startsWithReplyMarker(element.textContent));
  return [...new Set([...explicit, ...marked])];
};

const legacyProtectedForwardRoots = (doc: Document): HTMLElement[] =>
  [...doc.querySelectorAll<HTMLElement>('.gmail_quote, .gmail_quote_container, .moz-forward-container, blockquote, div')]
    .filter(element => startsWithForwardMarker(element.textContent));

const legacyElementStartsWithReplyMarker = (element: Element): boolean => {
  if (startsWithReplyMarker(element.textContent || '')) return true;
  for (const block of element.querySelectorAll('p, div, span, blockquote, pre, table')) {
    if (startsWithReplyMarker(block.textContent || '')) return true;
  }
  return false;
};

const legacyStructuralQuoteRoots = (doc: Document, protectedSet: Set<Element>, explicitElements: HTMLElement[]): HTMLElement[] => {
  const roots: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();
  const topLevel = [...doc.body.querySelectorAll<HTMLElement>(':scope > *')];
  for (let index = 0; index < topLevel.length; index += 1) {
    const element = topLevel[index];
    if (protectedSet.has(element) || seen.has(element)) continue;
    if (explicitElements.some(explicit => explicit === element || explicit.contains(element) || element.contains(explicit))) continue;
    if (legacyElementStartsWithReplyMarker(element)) {
      roots.push(element);
      seen.add(element);
      for (let tail = index + 1; tail < topLevel.length; tail += 1) {
        const sibling = topLevel[tail];
        if (!seen.has(sibling)) { roots.push(sibling); seen.add(sibling); }
      }
      break;
    }
  }
  return roots;
};

const legacyCandidateGroups = (doc: Document, protectedForwards: HTMLElement[]): HTMLElement[][] => {
  const protectedSet = new Set(protectedForwards);
  const explicit = legacyQuoteElements(doc)
    .filter(element => !protectedSet.has(element))
    .filter(element => !startsWithForwardMarker(element.textContent));
  const explicitTop = legacyUniqueTopLevel(explicit);
  const groups = explicitTop.map(element => [element]);
  const structuralGroup = legacyStructuralQuoteRoots(doc, protectedSet, explicitTop);
  if (structuralGroup.length) groups.push(structuralGroup);
  return groups;
};

const FIXTURES = [
  { name: 'nested reply blockquotes', html: '<div id="reply">Current answer</div><blockquote id="q1">older<div>On Mon, Jan wrote:<blockquote id="q2">oldest</blockquote></div></blockquote>' },
  { name: 'forward envelope with a nested reply', html: '<div id="fwd">---------- Forwarded message ---------<div id="from">From: a</div><blockquote id="inside">On Tue, Bob wrote:<div>old reply</div></blockquote></div>' },
  { name: 'gmail wrapper inside a plain div', html: '<div id="wrap"><div class="gmail_quote" id="g">On Wed, X wrote:<div>quoted</div></div></div>' },
  { name: 'structural reply without a provider wrapper', html: '<div id="root"><p id="marker">On Thu, Y wrote:</p><div id="history">old one</div><div id="history2">old two</div></div>' },
  { name: 'several top-level quotes', html: '<blockquote id="a">On Fri, A wrote:<div>a</div></blockquote><div id="middle">fresh</div><blockquote id="b">On Sat, B wrote:<div>b</div></blockquote>' },
  { name: 'forward containing an old reply and a new message', html: '<div id="new">fresh text</div><div id="f">---------- Forwarded message ---------<div>From: a</div><blockquote id="old">Dnia 25 sierpnia 2026 Jan napisał(a):<div>stara treść</div></blockquote></div>' },
];

const installedGroups = (doc: Document): string[][] => {
  const groups: string[][] = [];
  for (const element of doc.querySelectorAll<HTMLElement>('[data-mailflow-quote-group]')) {
    const index = Number((element.dataset.mailflowQuoteGroup || '').split('-').pop());
    (groups[index] ||= []).push(element.id || element.tagName.toLowerCase());
  }
  return groups;
};

describe('message quote folding classification', () => {
  it('protects forwarded messages, including the Gmail delimiter', () => {
    assert.equal(startsWithForwardMarker('---------- Forwarded message ---------\nFrom: sender@example.com'), true);
    assert.equal(startsWithForwardMarker('Begin forwarded message:\nFrom: sender@example.com'), true);
    assert.equal(startsWithForwardMarker('New reply\n\n---------- Forwarded message ---------'), false);
  });

  it('recognizes common reply markers without treating forwards as replies', () => {
    assert.equal(startsWithReplyMarker('On Tue, Aug 25, 2026 Name <n@example.com> wrote:\nOld body'), true);
    assert.equal(startsWithReplyMarker('Dnia 25 sierpnia 2026 Jan napisał(a):\nStara treść'), true);
    assert.equal(startsWithReplyMarker('-----Original Message-----\nFrom: sender@example.com'), true);
    assert.equal(startsWithReplyMarker('---------- Forwarded message ---------'), false);
  });

  it('folds a plain-text reply tail but keeps a forwarded message fully visible', () => {
    const reply = 'Current answer\n\nOn Tue, Name wrote:\n> old line one\n> old line two';
    assert.equal(plainTextBoundary(reply), reply.indexOf('On Tue'));
    const quotedTail = 'Current answer\n\n> old line one\n> old line two';
    assert.equal(plainTextBoundary(quotedTail), quotedTail.indexOf('> old'));
    assert.equal(plainTextBoundary('FYI\n\n---------- Forwarded message ---------\nFrom: sender@example.com'), -1);
    const nestedForward = 'FYI\n\n---------- Forwarded message ---------\nFrom: sender@example.com\n\nImmediate forwarded body\n\nDnia 25 sierpnia 2026 Jan napisał(a):\n> older reply';
    assert.equal(plainTextBoundary(nestedForward), nestedForward.indexOf('Dnia 25'));
  });

  it('does not fold a single incidental greater-than line or interleaved replies', () => {
    assert.equal(plainTextBoundary('Note\n> one quoted-looking line'), -1);
    assert.equal(plainTextBoundary('> question one\nanswer one\n> question two\nanswer two'), -1);
  });
});

describe('early-exit visible text', () => {
  it('matches textContent normalization on nested fixtures for every prefix length', () => {
    const doc = dom('<div id="outer">First line<div id="middle">  second\t line  <span>third</span></div><blockquote id="quote">On Tue, X wrote:<div>old</div></blockquote></div>');
    for (const element of doc.querySelectorAll('*')) {
      const expected = normalizedLines(element.textContent);
      for (const max of [1, 2, 4, 10]) {
        assert.deepEqual(elementTextLines(element, max), expected.slice(0, max), `${element.tagName}#${element.id} prefix ${max}`);
      }
    }
  });

  it('stops after the requested number of lines instead of walking the rest', () => {
    const doc = dom(`<div id="root">${'marker line\n'.repeat(4)}<div id="huge">${'tail line\n'.repeat(5000)}</div></div>`);
    const root = doc.getElementById('root') as HTMLElement;
    const huge = doc.getElementById('huge') as HTMLElement;
    let tailReads = 0;
    const original = huge.firstChild as Text;
    Object.defineProperty(original, 'data', { configurable: true, get: () => { tailReads += 1; return 'tail line\n'.repeat(5000); } });
    assert.deepEqual(elementTextLines(root, 4), ['marker line', 'marker line', 'marker line', 'marker line']);
    assert.equal(tailReads, 0, 'the walk must not reach text past the fourth line');
  });
});

describe('quote folding groups', () => {
  for (const fixture of FIXTURES) {
    it(`matches the textContent reference for ${fixture.name}`, () => {
      const referenceDoc = dom(fixture.html);
      const protectedForwards = legacyProtectedForwardRoots(referenceDoc);
      const referenceGroups = legacyCandidateGroups(referenceDoc, protectedForwards).map(group => group.map(element => element.id || element.tagName.toLowerCase()));

      const doc = dom(fixture.html);
      const result = installMessageQuoteFolding(doc, { showLabel: 'Show quoted text', hideLabel: 'Hide quoted text', onChange: null });
      assert.deepEqual(installedGroups(doc), referenceGroups);
      assert.equal(result.count, referenceGroups.length);
      assert.equal(result.protectedForwardCount, protectedForwards.length);
    });
  }

  it('folds a plain-text reply tail through the same entry point', () => {
    const doc = dom('<pre data-mailflow-plain-text="true">Current answer\n\nOn Tue, Name wrote:\n&gt; old</pre>');
    const result = installMessageQuoteFolding(doc, { showLabel: 'Show', hideLabel: 'Hide', onChange: null });
    assert.equal(result.count, 1);
    assert.ok(doc.querySelector('[data-mailflow-quote-group="mailflow-quote-plain"]'));
  });
});
