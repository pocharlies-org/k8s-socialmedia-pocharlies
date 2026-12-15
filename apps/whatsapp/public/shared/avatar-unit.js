// avatar-unit.js — unidad de avatar canónica (DGX-2011, recomendación del architect).
// Fichero JS llano SIN `export`: son válidos tanto `<script src>` clásico (Babel
// standalone, script plano) como `import './avatar-unit.js'` (ESM, por efecto
// lateral → globalThis.AvatarUnit). Fuente canónica: dgx-messages
// `static/messages/shared/avatar-unit.js`; cada repo consumidor vendoriza una copia y un
// test de contrato fija su SHA — si una copia diverge, la CI del repo se pone roja.
// Fusiona: iniciales por graphema de k8s-socialmedia `text-initials.mjs` (UX #45.2)
// y el resolutor known-good/TTL de dgx-messages `static/messages/app/atoms.jsx` (DGX-1969).
(function (global) {
  'use strict';

  // UX #45.2: la inicial de un avatar es un graphema completo. Una bandera son dos
  // indicadores regionales (dos code points): cortar por code point deja huérfanos.
  var segmenter = typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('es', { granularity: 'grapheme' }) : null;

  function graphemesOf(value) {
    var text = String(value == null ? '' : value);
    return segmenter ? Array.from(segmenter.segment(text), function (g) { return g.segment; }) : Array.from(text);
  }

  function firstGrapheme(value) {
    return graphemesOf(String(value == null ? '' : value).trim())[0] || '';
  }

  // Dos palabras → primera letra de cada una; una palabra → sus dos primeros
  // graphemas. «Rubén García» → «RG»; 🇪🇸 → 🇪🇸 (un graphema, no dos code points).
  function initialsOf(label, fallback) {
    var parts = String(label == null ? '' : label).trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return fallback || '';
    if (parts.length > 1) return (graphemesOf(parts[0])[0] + graphemesOf(parts[1])[0]).toLocaleUpperCase();
    return graphemesOf(parts[0]).slice(0, 2).join('').toLocaleUpperCase();
  }

  // Fotos que respondieron mal no se vuelven a pedir durante un rato (DGX-1969):
  // cada superficie montaba su <img> y repetía el 404/503 en cada render.
  var FAILED_TTL_MS = 5 * 60 * 1000;
  var _failed = new Map();  // url → hora del fallo
  function avatarRecentlyFailed(url) {
    var at = url ? _failed.get(url) : 0;
    if (!at) return false;
    if (Date.now() - at < FAILED_TTL_MS) return true;
    _failed.delete(url);
    return false;
  }
  function markAvatarFailed(url) {
    if (!url) return;
    _failed.set(url, Date.now());
    _ok.delete(url);
    _saveOk();
  }

  // URLs de avatar que ya pintaron bien alguna vez, persistidas (DGX-1969): una
  // known-good se sirve del caché del navegador (max-age=3600 en /avatar), así que
  // al cambiar de chat o al refrescar se pinta de inmediato, sin esperar el
  // IntersectionObserver.
  var OK_KEY = 'md.avatarsOk';
  var OK_MAX = 800;
  function _saveOk() {
    try { global.localStorage.setItem(OK_KEY, JSON.stringify(Array.from(_ok))); } catch (e) {}
  }
  var _ok = (function () {
    try { return new Set(JSON.parse(global.localStorage.getItem(OK_KEY) || '[]')); }
    catch (e) { return new Set(); }
  })();
  function avatarKnownGood(url) {
    return !!url && _ok.has(url) && !avatarRecentlyFailed(url);
  }
  function markAvatarOk(url) {
    if (!url || _ok.has(url)) return;
    _ok.add(url);
    while (_ok.size > OK_MAX) _ok.delete(_ok.values().next().value);
    _saveOk();
  }

  global.AvatarUnit = {
    graphemesOf: graphemesOf,
    firstGrapheme: firstGrapheme,
    initialsOf: initialsOf,
    avatarRecentlyFailed: avatarRecentlyFailed,
    markAvatarFailed: markAvatarFailed,
    avatarKnownGood: avatarKnownGood,
    markAvatarOk: markAvatarOk,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
