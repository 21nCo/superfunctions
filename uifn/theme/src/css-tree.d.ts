declare module 'css-tree' {
  interface Node {
    type: string;
    name?: string;
    children?: List;
  }

  interface List {
    first: Node | null;
    last: Node | null;
    size: number;
    replace(item: object, replacement: List): void;
  }

  export function parse(value: string, options: { context: 'value'; parseCustomProperty: boolean }): Node;
  export function walk(node: Node, visit: { leave(node: Node, item: object, list: List): void }): void;
  export const lexer: { matchProperty(property: string, node: Node): { matched: unknown } };
}
