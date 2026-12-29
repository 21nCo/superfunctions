import { defineConfig } from 'vitest/config';
import { productsFromSource } from '../core/vitest.from-source';

export default defineConfig({ plugins: [productsFromSource] });
