'use client';

import { use, useEffect, useState } from 'react';
import { useTheme } from 'next-themes';

export function Mermaid({ chart }: { chart: string }) {
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  if (!mounted) return null;
  return <MermaidContent chart={chart} />;
}

const cache = new Map<string, Promise<unknown>>();

function cachePromise<T>(key: string, setPromise: () => Promise<T>): Promise<T> {
  const cached = cache.get(key);
  if (cached) return cached as Promise<T>;

  const promise = setPromise();
  cache.set(key, promise);
  return promise;
}

// The render is cached by chart and theme, never by useId(): a component that suspends before it
// first commits can get a new id on retry, and use() then gets a new promise and throws (React #482).
// The id is also a plain DOM id, which mermaid needs for its render element.
function renderId(chart: string, theme: string): string {
  let hash = 0;
  for (let index = 0; index < chart.length; index += 1) {
    hash = (Math.imul(hash, 31) + chart.charCodeAt(index)) >>> 0;
  }
  return `mermaid-${hash.toString(36)}-${theme}`;
}

function MermaidContent({ chart }: { chart: string }) {
  const { resolvedTheme } = useTheme();
  const theme = resolvedTheme === 'dark' ? 'dark' : 'default';
  const { default: mermaid } = use(cachePromise('mermaid', () => import('mermaid')));

  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'loose',
    fontFamily: 'inherit',
    themeCSS: 'margin: 1.5rem auto 0;',
    theme,
  });

  const { svg, bindFunctions } = use(
    cachePromise(`${theme}-${chart}`, () => {
      return mermaid.render(renderId(chart, theme), chart.replaceAll('\\n', '\n'));
    }),
  );

  return (
    <div
      ref={(container) => {
        if (container) bindFunctions?.(container);
      }}
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
