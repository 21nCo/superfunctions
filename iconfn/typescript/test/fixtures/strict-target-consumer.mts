import {
  defineIconTarget, type IconFnConfig, type NonReactIconTarget, type ReactIconTarget, type StrictIconTarget,
} from "@iconfn/core";

const reactDefault: StrictIconTarget = { framework: "react", outDir: "icons" };
const reactEnabled: StrictIconTarget = { framework: "react", outDir: "icons", extensionlessImports: true };
const reactDisabled: StrictIconTarget = { framework: "react", outDir: "icons", extensionlessImports: false };
const svelteTarget: StrictIconTarget = { framework: "svelte", outDir: "icons" };
const svgTarget: StrictIconTarget = { framework: "svg", outDir: "icons" };
const spriteTarget: StrictIconTarget = { framework: "sprite", outDir: "icons" };

const builtReact: ReactIconTarget = defineIconTarget({
  framework: "react", outDir: "icons", importPath: "./icons", extensionlessImports: true,
});
const builtReactDisabled: ReactIconTarget = defineIconTarget({
  framework: "react", outDir: "icons", extensionlessImports: false,
});
const builtSvelte: NonReactIconTarget = defineIconTarget({ framework: "svelte", outDir: "icons" });
const builtSvg: NonReactIconTarget = defineIconTarget({ framework: "svg", outDir: "icons" });
const builtSprite: NonReactIconTarget = defineIconTarget({ framework: "sprite", outDir: "icons" });
const forwardedStrict: StrictIconTarget = defineIconTarget(reactDefault);

const config: IconFnConfig = {
  icons: ["lucide:house"],
  targets: [
    reactDefault, reactEnabled, reactDisabled, svelteTarget, svgTarget, spriteTarget,
    builtReact, builtReactDisabled, builtSvelte, builtSvg, builtSprite, forwardedStrict,
  ],
};

type LooseTarget = IconFnConfig["targets"][number];
interface ExtendedLooseTarget extends LooseTarget {
  label: string;
}
interface ExtendedReactTarget extends ReactIconTarget {
  label: string;
}
interface ExtendedNonReactTarget extends NonReactIconTarget {
  label: string;
}

const looseRecord: Record<string, unknown> = config.targets[0];
const labeledLoose: ExtendedLooseTarget = { framework: "svelte", outDir: "icons", label: "nav" };
const extendedLoose: LooseTarget = labeledLoose;
const labeledReact: ExtendedReactTarget = { framework: "react", outDir: "icons", label: "nav" };
const extendedReact: ReactIconTarget = labeledReact;
const labeledNonReact: ExtendedNonReactTarget = { framework: "svg", outDir: "icons", label: "nav" };
const extendedNonReact: NonReactIconTarget = labeledNonReact;
const strictRecord: Record<string, unknown> = forwardedStrict;

// @ts-expect-error extensionlessImports is React-only
const badSvelteTrue: StrictIconTarget = { framework: "svelte", outDir: "icons", extensionlessImports: true };
// @ts-expect-error extensionlessImports is React-only
const badSvelteFalse: StrictIconTarget = { framework: "svelte", outDir: "icons", extensionlessImports: false };
// @ts-expect-error extensionlessImports is React-only
const badSvgTrue: StrictIconTarget = { framework: "svg", outDir: "icons", extensionlessImports: true };
// @ts-expect-error extensionlessImports is React-only
const badSvgFalse: StrictIconTarget = { framework: "svg", outDir: "icons", extensionlessImports: false };
// @ts-expect-error extensionlessImports is React-only
const badSpriteTrue: StrictIconTarget = { framework: "sprite", outDir: "icons", extensionlessImports: true };
// @ts-expect-error extensionlessImports is React-only
const badSpriteFalse: StrictIconTarget = { framework: "sprite", outDir: "icons", extensionlessImports: false };

// @ts-expect-error extensionlessImports is React-only
const badBuiltSvelteTrue = defineIconTarget({ framework: "svelte", outDir: "icons", extensionlessImports: true });
// @ts-expect-error extensionlessImports is React-only
const badBuiltSvelteFalse = defineIconTarget({ framework: "svelte", outDir: "icons", extensionlessImports: false });
// @ts-expect-error extensionlessImports is React-only
const badBuiltSvgTrue = defineIconTarget({ framework: "svg", outDir: "icons", extensionlessImports: true });
// @ts-expect-error extensionlessImports is React-only
const badBuiltSvgFalse = defineIconTarget({ framework: "svg", outDir: "icons", extensionlessImports: false });
// @ts-expect-error extensionlessImports is React-only
const badBuiltSpriteTrue = defineIconTarget({ framework: "sprite", outDir: "icons", extensionlessImports: true });
// @ts-expect-error extensionlessImports is React-only
const badBuiltSpriteFalse = defineIconTarget({ framework: "sprite", outDir: "icons", extensionlessImports: false });

const indirectBadSvelte = { framework: "svelte" as const, outDir: "icons", extensionlessImports: false };
// @ts-expect-error non-literal non-React target still rejects extensionlessImports
const badIndirectAssigned: StrictIconTarget = indirectBadSvelte;
// @ts-expect-error non-literal non-React target still rejects extensionlessImports
const badIndirectBuilt = defineIconTarget(indirectBadSvelte);

export {
  config, looseRecord, extendedLoose, extendedReact, extendedNonReact, strictRecord,
  badSvelteTrue, badSvelteFalse, badSvgTrue, badSvgFalse, badSpriteTrue, badSpriteFalse,
  badBuiltSvelteTrue, badBuiltSvelteFalse, badBuiltSvgTrue, badBuiltSvgFalse, badBuiltSpriteTrue, badBuiltSpriteFalse,
  badIndirectAssigned, badIndirectBuilt,
};
