const target = document.querySelector<HTMLElement>('#toolbar')!;
const count = document.querySelector('output')!;
const onActivate = () => { count.value = String(Number(count.value) + 1); };
const controls = [
  { label: 'Hidden', value: 'hidden' },
  { label: 'First', value: 'A B' },
  { label: 'Unavailable', value: 'unavailable', disabled: true },
  { label: 'Last', value: 'a-b' },
];
const query = new URLSearchParams(location.search);
const items = query.has('explicit') ? [{ id: 'unmounted' }, ...controls.map(({ value }) => ({ id: value }))] : undefined;

switch (query.get('framework')) {
  case 'react': {
    const { createElement } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { ToolbarRoot, ToolbarButton } = await import('@uifn/react/toolbar');
    createRoot(target).render(createElement(ToolbarRoot, { items }, controls.map(({ label, ...control }) => {
      const polymorphic = control.disabled && query.has('polymorphic');
      return createElement(ToolbarButton, {
        key: label,
        ...control,
        onClick: onActivate,
        onClickCapture: polymorphic ? onActivate : undefined,
        onAuxClick: polymorphic ? onActivate : undefined,
        render: polymorphic ? ({ props }) => createElement('a', { ...props, href: '#unavailable' }) : undefined,
      }, label);
    })));
    break;
  }
  case 'solid': {
    const { createComponent } = await import('solid-js');
    const { render } = await import('solid-js/web');
    const { ToolbarRoot, ToolbarButton } = await import('@uifn/solid/toolbar');
    render(() => createComponent(ToolbarRoot, {
      items,
      get children() {
        return controls.map(({ label, ...control }) => createComponent(ToolbarButton, {
          ...control, onClick: onActivate, children: label,
        }));
      },
    }), target);
    break;
  }
  case 'svelte': {
    const { mount } = await import('svelte');
    const { default: ToolbarScenario } = await import('./svelte/ToolbarScenario.svelte');
    mount(ToolbarScenario, { target, props: { controls, items, onActivate } });
    break;
  }
}
