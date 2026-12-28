import { TableContract, type TableProps } from '@uifn/core/primitives/table';
import type { SvelteGeneratedDefinition } from '../../internal/compound.js';
import { svelteDomMount } from '../../internal/dom-mount.js';
import { createUIFnStickyHeaderAdapterBinding } from '@uifn/dom';

export const TableDefinition: SvelteGeneratedDefinition<TableProps> = {
  name: 'Table',
  family: 'static-foundation',
  kind: 'typed-static-contract',
  rootPart: 'root',
  inputNames: ["striped"],
  contextKey: Symbol('uifn.Table'),
  contract: TableContract as never,
  domMount: svelteDomMount,
  domBindings: [/* @__PURE__ */ createUIFnStickyHeaderAdapterBinding({"header":"header","property":"--uifn-table-header-rendered-size"})],
};
