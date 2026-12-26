import type { DesignProp } from '../../types';
import { isTokenReference } from '../../validate';
import { literal } from '../literal';
import { resolveDesign, withinCapacity, type ResolvedNode } from '../resolve';
import type { CompileResult, DesignCompilerCatalog } from '../types';

function indent(lines: string[]): string[] {
  return lines.map((line) => `  ${line}`);
}

function fragment(nodes: string[]): string[] {
  return nodes.length ? ['<>', ...indent(nodes), '</>'] : ['<></>'];
}

function propValue(value: DesignProp): string {
  return isTokenReference(value) ? `tokens[${literal(value.$token)}]` : literal(value);
}

/**
 * Compile a parsed design document to the source of a React module (JSX, automatic runtime) whose default export
 * renders it. The catalog is the verified canvas metadata for the document's catalog version.
 */
export function compileReact(input: unknown, catalog: DesignCompilerCatalog): CompileResult {
  return withinCapacity(() => {
    const resolved = resolveDesign(input, catalog);
    if (!resolved.ok) return resolved;
    const imports = new Map<string, Set<string>>();
    const use = (module: string, name: string) => {
      imports.set(module, (imports.get(module) ?? new Set()).add(name));
      return name;
    };

    // Every document string is printed as a JavaScript literal, never as JSX text or an attribute string.
    function render(node: ResolvedNode): string[] {
      if (node.kind === 'text') return [`{${literal(node.text)}}`];
      if (node.kind === 'alternatives') {
        const names = node.alternatives.map(({ name }) => name);
        // Iterbar lists an object's keys, and JavaScript moves integer-like keys such as "2" to the front.
        const ordered = Object.keys(Object.fromEntries(names.map((name) => [name, true])))
          .every((name, index) => name === names[index]);
        return [
          `<${use('@iterbar/react', 'Variants')}`,
          `  slot={${literal(node.slot)}}`,
          `  default={${literal(node.default)}}`,
          ordered ? '  variants={{' : '  variants={new Proxy({',
          ...node.alternatives.flatMap(({ name, nodes }) => indent(indent([
            `${literal(name)}: (`, ...indent(fragment(nodes.flatMap(render))), '),',
          ]))),
          ordered ? '  }}' : `  }, { ownKeys: () => ${literal(names)} })}`,
          '/>',
        ];
      }
      const tag = use(`@uifn/components-react/${node.primitive}`, node.exportName);
      const open = [`<${tag}`, ...node.props.map(([name, value]) => `${name}={${propValue(value)}}`)].join(' ');
      return node.children.length ? [`${open}>`, ...indent(node.children.flatMap(render)), `</${tag}>`] : [`${open} />`];
    }

    const body = fragment(resolved.nodes.flatMap(render));
    const code = [
      ...[...imports].sort(([left], [right]) => (left < right ? -1 : 1))
        .map(([module, names]) => `import { ${[...names].sort().join(', ')} } from '${module}';`),
      ...(resolved.tokens.size
        ? ['', 'const tokens = {', ...[...resolved.tokens].map(([name, value]) => `  ${literal(name)}: ${literal(value)},`), '};']
        : []),
      ...(imports.size ? [''] : []),
      'export default function Design() {',
      '  return (',
      ...indent(indent(body)),
      '  );',
      '}',
    ];
    return { ok: true, code: `${code.join('\n')}\n` };
  });
}
