import type { DesignProp, JsonValue } from '../../types';
import { isTokenReference } from '../../validate';
import { literal } from '../literal';
import { resolveDesign, withinCapacity, type ResolvedNode } from '../resolve';
import type { CompileResult, DesignCompilerCatalog } from '../types';

// A literal may appear in the script as well as in an expression in the template.
const expression = (value: JsonValue): string => literal(value).replaceAll('<', '\\u003c');

// The adapter bundled with @uifn/components-svelte 0.0.33 does not forward these props to the positioner.
const overlaysWithoutOffsets = new Set(['popover', 'tooltip', 'hover-card']);
const overlayOffsetProps = new Set(['sideOffset', 'alignOffset', 'collisionPadding']);

function sveltePropProblem(primitive: string, name: string): string | undefined {
  if (overlaysWithoutOffsets.has(primitive) && overlayOffsetProps.has(name)) {
    return 'The supported Svelte components do not apply this positioning prop.';
  }
}

function propValue(value: DesignProp): string {
  return isTokenReference(value) ? `tokens[${expression(value.$token)}]` : expression(value);
}

/** Compile a parsed design document to a Svelte 5 component using verified canvas metadata. */
export function compileSvelte(input: unknown, catalog: DesignCompilerCatalog): CompileResult {
  return withinCapacity(() => {
    const resolved = resolveDesign(input, catalog, sveltePropProblem);
    if (!resolved.ok) return resolved;
    const imports = new Map<string, Set<string>>();
    const snippets: string[] = [];
    let nextSnippet = 0;

    function render(node: ResolvedNode): string {
      if (node.kind === 'text') return `{${expression(node.text)}}`;
      if (node.kind === 'alternatives') {
        imports.set('@iterbar/svelte', new Set(['Variants']));
        const names = node.alternatives.map(({ name }) => name);
        const entries = node.alternatives.map(({ name, nodes }) => {
          const snippet = `alternative${nextSnippet++}`;
          // Top-level snippets can be used in any component without becoming implicit slot props.
          snippets.push(`{#snippet ${snippet}()}${nodes.map(render).join('')}{/snippet}`);
          return `    ${expression(name)}: { snippet: ${snippet} },`;
        });
        const ordered = Object.keys(Object.fromEntries(names.map((name) => [name, true])))
          .every((name, index) => name === names[index]);
        // The registry lists Object.keys(); integer keys must keep their order from the design.
        const variants = ordered ? ['{{', ...entries, '  }}'] : [
          '{new Proxy({', ...entries, `  }, { ownKeys: () => ${expression(names)} })}`,
        ];
        return [
          '<Variants',
          // A direct slot attribute is reserved by Svelte for legacy named slots.
          `  {...{ slot: ${expression(node.slot)} }}`,
          `  default={${expression(node.default)}}`,
          `  variants=${variants.join('\n')}`,
          '/>',
        ].join('\n');
      }
      const module = `@uifn/components-svelte/${node.primitive}`;
      imports.set(module, (imports.get(module) ?? new Set()).add(node.exportName));
      const open = [`<${node.exportName}`, ...node.props.map(([name, value]) => `${name}={${propValue(value)}}`)].join(' ');
      return node.children.length
        ? `${open}>${node.children.map(render).join('')}</${node.exportName}>`
        : `${open} />`;
    }

    // Joining without markup whitespace keeps adjacent text nodes exactly as the document provides them.
    const body = resolved.nodes.map(render).join('');
    const script = [...imports.keys()].sort().map((module) =>
      `  import { ${[...imports.get(module)!].sort().join(', ')} } from '${module}';`);
    if (resolved.tokens.size) {
      script.push('', '  const tokens = {',
        ...[...resolved.tokens].map(([name, value]) => `    ${expression(name)}: ${expression(value)},`), '  };');
    }
    const sections = [
      ...(script.length ? [['<script>', ...script, '</script>'].join('\n')] : []),
      ...snippets,
      body,
    ];
    return { ok: true, code: `${sections.join('\n\n')}\n` };
  });
}
