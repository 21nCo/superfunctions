// @vitest-environment jsdom
import { fileURLToPath } from 'node:url';
import { Input as HeadlessInput } from '@uifn/svelte/input';
import { Textarea as HeadlessTextarea } from '@uifn/svelte/textarea';
import { normalizePath } from 'vite';
import { describeTextValue } from '../../svelte/tests/textarea-value-cases';
import { Input } from '../src/generated/input/index.js';
import { Textarea } from '../src/generated/textarea/index.js';

const entry = (path: string) => `/@fs/${normalizePath(fileURLToPath(new URL(path, import.meta.url))).replace(/^\//, '')}`;

// This package tests with an older Svelte than @uifn/svelte does, so both kinds of parts run here.
describeTextValue('styled', { input: Input.Root, textarea: Textarea.Root }, entry('./textarea-value-ssr-entry.ts'));
describeTextValue('headless', { input: HeadlessInput.Root, textarea: HeadlessTextarea.Root }, entry('../../svelte/tests/textarea-value-ssr-entry.ts'));
