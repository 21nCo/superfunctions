import { Input, Textarea } from '../lib/index.js';
import { describeTextValue } from './textarea-value-cases';

describeTextValue('headless', { input: Input.Root, textarea: Textarea.Root }, '/tests/textarea-value-ssr-entry.ts');
