const target = document.querySelector<HTMLElement>('#toolbar')!;
const count = document.querySelector('output')!;
const onActivate = () => { count.value = String(Number(count.value) + 1); };
const controls = ['First', 'Unavailable', 'Last'];

switch (new URLSearchParams(location.search).get('framework')) {
  case 'react': {
    const { createElement } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { ToolbarRoot, ToolbarButton } = await import('@uifn/react/toolbar');
    createRoot(target).render(createElement(ToolbarRoot, {}, controls.map((label) => (
      createElement(ToolbarButton, { key: label, value: label, disabled: label === 'Unavailable', onClick: onActivate }, label)
    ))));
    break;
  }
  case 'solid': {
    const { createComponent } = await import('solid-js');
    const { render } = await import('solid-js/web');
    const { ToolbarRoot, ToolbarButton } = await import('@uifn/solid/toolbar');
    render(() => createComponent(ToolbarRoot, {
      get children() {
        return controls.map((label) => createComponent(ToolbarButton, {
          value: label, disabled: label === 'Unavailable', onClick: onActivate, children: label,
        }));
      },
    }), target);
    break;
  }
  case 'svelte': {
    const { mount } = await import('svelte');
    const { default: ToolbarScenario } = await import('./svelte/ToolbarScenario.svelte');
    mount(ToolbarScenario, { target, props: { controls, onActivate } });
    break;
  }
}
