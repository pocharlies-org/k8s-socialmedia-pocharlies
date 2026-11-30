// UX #45.2: la inicial de un avatar es un grapheme completo. DGX-2011: la
// implementación vive en la unidad canónica shared/avatar-unit.js (fuente:
// dgx-messages static/messages/shared/avatar-unit.js; test/avatar-unit.test.mjs fija su
// SHA). Este módulo la reexporta para los imports ESM existentes.
import './shared/avatar-unit.js';

export const { graphemesOf, firstGrapheme, initialsOf } = globalThis.AvatarUnit;
