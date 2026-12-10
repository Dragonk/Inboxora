import 'global-jsdom/register';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanOfficeXml, cleanOfficeXmlResult } from './DocxPreview.tsx';

test('a clean package part reports no change so the re-zip can be skipped', () => {
  const result = cleanOfficeXmlResult('<root><Relationship Target="media/image1.png"/><p>text</p></root>', true);
  assert.equal(result.changed, false);
  assert.match(cleanOfficeXml('<root><p>text</p></root>', false), /<p>text<\/p>/);
});

test('external relationships, alt chunks and active attributes are removed and reported', () => {
  const source = '<root><Relationship Id="a" Target="https://evil.example/x" TargetMode="External"/><Relationship Id="b" Target="media/image1.png"/><p onclick="run()" src="https://evil.example/y">text</p><altChunk/></root>';
  const result = cleanOfficeXmlResult(source, true);
  assert.equal(result.changed, true);
  assert.doesNotMatch(result.xml, /evil\.example/);
  assert.doesNotMatch(result.xml, /altChunk|onclick/);
  assert.match(result.xml, /media\/image1\.png/);
  assert.match(result.xml, /text/);
});
