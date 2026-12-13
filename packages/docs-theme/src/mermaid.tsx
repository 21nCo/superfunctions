"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTheme } from "next-themes";

/**
 * Mermaid colours from the Superfunctions tokens (tokens.css), so diagrams match the page in
 * light and dark instead of Mermaid's default lavender boxes and yellow groups.
 * Mermaid derives shades from these values, so they must be literal hex, not `var(...)`: when a
 * `--color-fd-*` value in tokens.css changes, change it here too. Four values are diagram-only and
 * have no token: the box borders (#cfcfcf light, #3d3d3d dark), a step stronger than the page
 * border so boxes stay visible, and the group backgrounds (#fbfbfb light, #0f1211 dark), a
 * step off the page background.
 */
const PALETTES = {
  light: {
    background: "#ffffff",
    primaryColor: "#f7f7f7",
    primaryTextColor: "#1a1a1a",
    primaryBorderColor: "#cfcfcf",
    secondaryColor: "#ffffff",
    tertiaryColor: "#ffffff",
    lineColor: "#666666",
    textColor: "#1a1a1a",
    clusterBkg: "#fbfbfb",
    clusterBorder: "#e5e5e5",
    edgeLabelBackground: "#ffffff",
    noteBkgColor: "#f7f7f7",
    noteTextColor: "#1a1a1a",
    noteBorderColor: "#e5e5e5",
    actorBkg: "#f7f7f7",
    actorBorder: "#cfcfcf",
    actorLineColor: "#666666",
    actorTextColor: "#1a1a1a",
    signalColor: "#1a1a1a",
    signalTextColor: "#1a1a1a",
  },
  dark: {
    background: "#0b0d0c",
    primaryColor: "#131615",
    primaryTextColor: "#e8e8e8",
    primaryBorderColor: "#3d3d3d",
    secondaryColor: "#0b0d0c",
    tertiaryColor: "#0b0d0c",
    lineColor: "#a3a3a3",
    textColor: "#e8e8e8",
    clusterBkg: "#0f1211",
    clusterBorder: "#2f2f2f",
    edgeLabelBackground: "#0b0d0c",
    noteBkgColor: "#131615",
    noteTextColor: "#e8e8e8",
    noteBorderColor: "#2f2f2f",
    actorBkg: "#131615",
    actorBorder: "#3d3d3d",
    actorLineColor: "#a3a3a3",
    actorTextColor: "#e8e8e8",
    signalColor: "#e8e8e8",
    signalTextColor: "#e8e8e8",
  },
} as const;

/** The smallest scale a diagram is drawn at before its frame scrolls: 14px labels stay above 10px. */
const MIN_SCALE = 0.75;

/** CSS width for a diagram of a natural pixel width: fit the column, within MIN_SCALE..1. Exported for tests. */
export function diagramWidth(natural: number): string {
  return `min(${natural}px, max(100%, ${Math.round(natural * MIN_SCALE)}px))`;
}

/** Mermaid's initialize() options for a colour scheme. Exported for tests. */
export function mermaidConfig(scheme: "light" | "dark") {
  return {
    startOnLoad: false,
    securityLevel: "strict" as const,
    // A failed render throws instead of leaving Mermaid's error diagram in the page.
    suppressErrorRendering: true,
    fontFamily: "inherit",
    theme: "base" as const,
    themeVariables: { ...PALETTES[scheme], fontSize: "14px" },
  };
}

/**
 * Renders a Mermaid chart in the page's colour scheme. The diagram keeps its natural size and
 * the frame scrolls sideways when it is wider than the column, so labels stay readable on a
 * phone instead of shrinking to fit.
 */
export function Mermaid({ chart }: { chart: string }) {
  const id = useId().replace(/[^A-Za-z0-9_-]/g, "");
  const containerRef = useRef<HTMLDivElement | null>(null);
  const bindFunctionsRef = useRef<((element: Element) => void) | undefined>(undefined);
  const renderCountRef = useRef(0);
  const { resolvedTheme } = useTheme();
  const [svg, setSvg] = useState("");

  useEffect(() => {
    // Wait for next-themes: before it resolves, rendering would use the wrong scheme.
    if (resolvedTheme === undefined) return;
    let cancelled = false;
    (async () => {
      try {
        const { default: mermaid } = await import("mermaid");
        mermaid.initialize(mermaidConfig(resolvedTheme === "dark" ? "dark" : "light"));
        // A fresh id per render: Mermaid removes any element with the id it renders to, which
        // would take the diagram already on the page with it.
        renderCountRef.current += 1;
        const rendered = await mermaid.render(`mermaid-${id}-${renderCountRef.current}`, chart.replaceAll("\\n", "\n"));
        if (cancelled) return;
        bindFunctionsRef.current = rendered.bindFunctions;
        setSvg(rendered.svg);
      } catch {
        if (cancelled) return;
        bindFunctionsRef.current = undefined;
        setSvg("");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [chart, id, resolvedTheme]);

  useEffect(() => {
    const container = containerRef.current;
    if (!svg || !container) return;
    // Mermaid sizes the SVG to the column, capped at its natural width, so a wide diagram shrinks
    // its labels until they can't be read. Let it shrink to MIN_SCALE of its natural size to fit
    // the column, and past that keep that size and let the frame scroll.
    const element = container.querySelector("svg");
    const natural = Number.parseFloat(element?.style.maxWidth ?? "");
    if (element && Number.isFinite(natural) && natural > 0) {
      element.style.width = diagramWidth(natural);
      element.style.maxWidth = "none";
    }
    bindFunctionsRef.current?.(container);
  }, [svg]);

  // A new object on every render would make React 19 reset innerHTML and drop the sizing above
  // whenever the theme context re-renders with the same SVG.
  const html = useMemo(() => ({ __html: svg }), [svg]);

  if (!svg) return null;

  return (
    <div
      ref={containerRef}
      className="sf-docs-diagram"
      tabIndex={0}
      role="region"
      aria-label="Diagram"
      dangerouslySetInnerHTML={html}
    />
  );
}
