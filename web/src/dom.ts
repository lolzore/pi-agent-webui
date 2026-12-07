/*
 * Shared top-level DOM handles.
 *
 * These used to live in app.js/composer.js and were read by modules that app.js
 * also imports. Once those modules are ES modules, that is a cycle: the reader
 * can run before the declaring module's top-level const is initialized. This
 * module depends only on util, so every consumer gets a binding that is ready
 * before any feature module evaluates.
 */
import { $ } from '@/util';

export const chat = $('chat');
export const input = $('input');
