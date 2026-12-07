declare module 'css-tree' {
  interface Node {
    type: string;
    name?: string;
    children?: { first: Node | null; size: number };
  }

  export function parse(value: string, options: { context: 'value' }): Node;
  export function walk(node: Node, visit: (node: Node) => void): void;
  export const lexer: { matchProperty(property: string, node: Node): { matched: unknown } };
}
