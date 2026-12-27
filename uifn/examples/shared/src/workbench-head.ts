import { APPEARANCE_AXES, appearanceBootScript, definePolicy, getTheme, themeToVars } from '@uifn/theme';
import { WORKBENCH_APPEARANCE_REGISTRY } from './workbench-appearance.js';

/**
 * Applies the saved appearance before paint. A page opened with a theme query still applies it when the app starts.
 */
export function workbenchBootScript(): string {
  const boot = appearanceBootScript({
    ...WORKBENCH_APPEARANCE_REGISTRY,
    policy: definePolicy({}, WORKBENCH_APPEARANCE_REGISTRY),
  });
  const appearanceFields = APPEARANCE_AXES.filter((axis) => !axis.startsWith('scheme.'));
  const schemeFields = APPEARANCE_AXES.filter((axis) => axis.startsWith('scheme.')).map((axis) => axis.slice(7));
  // The store can read known choices from newer envelopes without writing them back. Give that same readable subset
  // to the v1 boot script. The script still validates profile selection and allow-lists every applied choice.
  return `(()=>{try{
    const storage=window.localStorage, record=x=>x!==null&&typeof x==="object"&&!Array.isArray(x);
    const known=(value,keys)=>keys.some(key=>Object.hasOwn(value,key));
    const localStorage={getItem(key){
      const stored=storage.getItem(key);
      try{
        const data=JSON.parse(stored);
        if(typeof data?.schemaVersion!=="number"||data.schemaVersion<=1||!Array.isArray(data.profiles))return stored;
        const profiles=data.profiles.filter(row=>{
          const appearance=row?.appearance;
          return record(appearance)&&(Object.keys(appearance).length===0||known(appearance,${JSON.stringify(appearanceFields)})||
            record(appearance.scheme)&&(Object.keys(appearance.scheme).length===0||known(appearance.scheme,${JSON.stringify(schemeFields)})));
        });
        return JSON.stringify({...data,schemaVersion:1,profiles});
      }catch{return stored}
    }};
    ${boot}
    const root=document.documentElement;
    if(root.hasAttribute("data-uifn-theme")||new URLSearchParams(window.location.search).get("theme"))return;
    const legacy=storage.getItem("uifn-catalog-theme");
    if(legacy==="dark"||legacy==="high-contrast-dark")root.setAttribute("data-uifn-theme","uifn-"+legacy);
  }catch{}})();`;
}

/**
 * The inline first-paint rules for the dark themes the boot script can set. They also set the canvas colours of the
 * catalog stylesheet, which knows only its own theme names and would paint the body light until the app has started.
 */
export function workbenchFirstPaintCss(): string {
  return (['uifn-dark', 'uifn-high-contrast-dark'] as const).map((name) => {
    const canvas = themeToVars(getTheme(name))['--uifn-color-surface-canvas'];
    return `html[data-uifn-theme="${name}"]{color-scheme:dark;background:${canvas};--catalog-bg:${canvas};--uifn-wb-canvas:${canvas}}`;
  }).join('');
}

const BOOT_ONLY_ATTRIBUTES = ['data-uifn-shape', 'data-uifn-typeface', 'data-uifn-size', 'data-uifn-density', 'dir'];

/**
 * Takes over `<html>` from the boot script: it follows the page's catalog theme, and the page's own elements carry the
 * other choices. A page that started without a theme on `<html>` keeps it that way.
 */
export function syncRootTheme(theme: string): void {
  const root = document.documentElement;
  if (!root.hasAttribute('data-uifn-theme')) return;
  for (const name of BOOT_ONLY_ATTRIBUTES) root.removeAttribute(name);
  root.setAttribute('data-uifn-theme', theme);
}
