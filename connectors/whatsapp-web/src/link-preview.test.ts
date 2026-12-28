import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getPreviewFromContent } from 'link-preview-js';

/**
 * Baileys builds the preview of a sent link with link-preview-js -> cheerio ->
 * css-select -> domutils. domutils is overridden to 4.x and patched
 * (pnpm-workspace.yaml); without the patch this parse throws.
 */
test('a link preview is still parsed with the overridden domutils', async () => {
  const preview = await getPreviewFromContent({
    url: 'https://example.com/pagina',
    headers: { 'content-type': 'text/html; charset=utf-8' },
    data: '<html><head><meta property="og:title" content="Hola"><meta property="og:description" content="Texto"></head><body></body></html>',
  });
  assert.equal('title' in preview && preview.title, 'Hola');
  assert.equal('description' in preview && preview.description, 'Texto');
});
