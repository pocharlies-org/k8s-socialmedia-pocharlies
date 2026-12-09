import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {firstGrapheme, initialsOf} from '../public/text-initials.mjs';
import {publicCommunity} from '../lib/communities.mjs';

test('las iniciales no parten graphemes compuestos (UX #45.2)', () => {
  assert.equal(firstGrapheme('🇪🇸 España'), '🇪🇸');
  assert.equal(initialsOf('🐜 Formigues'), '🐜F');
  assert.equal(initialsOf('Ana Ruiz'), 'AR');
  assert.equal(initialsOf('Pedro'), 'PE');
  assert.equal(initialsOf('   ', '?'), '?');
});

test('una comunidad se subtitula por sus grupos (UX #45.1)', async () => {
  const community = publicCommunity({
    id: '123@g.us', name: 'Casa', participantCount: 9,
    linkedGroups: [{id: 'a@g.us', name: 'A'}, {id: 'b@g.us', name: 'B'}],
  });
  assert.equal(community.groupCount, 2);
  assert.equal(publicCommunity({id: '123@g.us', name: 'Casa'}).groupCount, null);
  const ui = await readFile(new URL('../public/communities-ui.mjs', import.meta.url), 'utf8');
  assert.match(ui, /displayGroups\(community\.groupCount\)/);
  assert.match(ui, /displayGroups\(linkedGroups\.length\)/);
  assert.match(ui, /N grupo\(s\)|\? 'grupo' : 'grupos'/);
  // DGX-2011: app.js (script clásico) ya no copia el segmenter: usa la unidad
  // canónica, que index.html carga antes que app.js.
  const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(app, /AvatarUnit\.initialsOf/);
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.ok(html.indexOf('/shared/avatar-unit.js') < html.indexOf('/app.js'),
    'avatar-unit.js debe cargarse antes que app.js');
});
