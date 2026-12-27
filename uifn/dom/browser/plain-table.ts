import { acquireUIFnDomPlatform, createUIFnStickyHeaderAdapterBinding } from '@uifn/dom'

const root = document.querySelector<HTMLElement>('#orders')!
const lease = acquireUIFnDomPlatform({ root: root.ownerDocument })
const handles: Array<{ destroy(): void }> = []

createUIFnStickyHeaderAdapterBinding({
  header: 'header',
  property: '--uifn-table-header-rendered-size',
})({
  root,
  platform: lease.platform,
  controller: null,
  portalManagedExternally: false,
  bridge: {
    definition: { name: 'table' },
    getElement: (part) => root.querySelector<HTMLElement>(`[data-uifn-part="${part}"]`),
    getElementEntries: () => [],
  },
  add: (handle) => handles.push(handle),
})

// Call this when the table is removed.
export function removeStickyHeader() {
  handles.forEach((handle) => handle.destroy())
  lease.release()
}
