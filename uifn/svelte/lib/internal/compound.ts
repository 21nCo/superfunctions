import type { UIFnController, UIFnSnapshot } from '@uifn/core/controller';
import type { UIFnEnvironment } from '@uifn/core/environment';
import { mergePartProps, type UIFnDefaultPartContent, type UIFnPartProps } from '@uifn/core/parts';
import type { UIFnStaticPrimitiveContract } from '@uifn/core/primitives';
import {
  acquireUIFnDomPlatform,
  createUIFnNativeFormResetBinding,
  createUIFnPortal,
  type UIFnAdapterDomBindingContext,
  type UIFnAdapterDomBindingHandle,
  type UIFnDomResourceSnapshot,
  type UIFnPortalHandle,
  type UIFnPortalTarget,
} from '@uifn/dom';
import { DEV } from 'esm-env';
import type { Component, Snippet } from 'svelte';
import type { SvelteHTMLElements } from 'svelte/elements';

export type AnyRecord = Record<string, unknown>;
type AnyController = UIFnController<AnyRecord, AnyRecord, AnyRecord, AnyRecord>;
type AnyStaticContract = UIFnStaticPrimitiveContract<AnyRecord, AnyRecord, AnyRecord>;
export type SvelteElementName = Extract<keyof SvelteHTMLElements, string>;

/** What a DOM binding installer receives when the bridge mounts: the bridge, its controller and DOM platform. */
export type SvelteDomBindingContext = UIFnAdapterDomBindingContext<SveltePrimitiveBridge<any>>;
export type SvelteDomBindingHandle = UIFnAdapterDomBindingHandle;
/** Wires one kind of @uifn/dom behavior for a mounted primitive; the @uifn/dom adapter installers fit here. */
export type SvelteDomBindingInstaller = (context: SvelteDomBindingContext) => void;

/** Focus work a primitive must run after Svelte commits controller-driven attributes to the DOM. */
export interface SvelteCommitFocusHandle {
  /** The live controller's state changed; Svelte has not yet committed the matching action parameters. */
  changed(): void;
  /** A DOM commit for the live controller has landed. */
  committed(): void;
  destroy(): void;
}

/** Created for each live controller of a definition that lists it. */
export type SvelteCommitFocus = (bridge: SveltePrimitiveBridge<any>, controller: AnyController) => SvelteCommitFocusHandle;

export interface SveltePrimitiveDefinition<TInputs extends object = AnyRecord> {
  readonly name: string;
  readonly family: string;
  readonly kind: 'interactive-controller' | 'typed-static-contract';
  readonly rootPart: string;
  readonly inputNames: readonly string[];
  readonly contextKey: symbol;
  readonly createController?: (inputs: TInputs, environment: UIFnEnvironment) => AnyController;
  readonly contract?: AnyStaticContract;
  /** The @uifn/dom behaviors this primitive wires, in installation order; none when absent. */
  readonly domBindings?: readonly SvelteDomBindingInstaller[];
  /** Focus work that waits for Svelte's DOM commit; none when absent. */
  readonly commitFocus?: SvelteCommitFocus;
  /**
   * `field`: the primitive is a field whose `label` part names one control and
   * whose `control` part carries that control's props. `control`: rendered
   * inside a field, the primitive becomes that field's control.
   */
  readonly fieldRole?: 'field' | 'control';
  /** The part that needs an accessible name; development mode warns when it is mounted without one. */
  readonly namedPart?: string;
}

/** Svelte context through which a field's bridge reaches the controls rendered inside it. */
export const SVELTE_FIELD_CONTEXT = Symbol('uifn.field');

export interface SveltePrimitiveRenderPayload {
  readonly props: Record<string, unknown>;
  readonly action: (node: HTMLElement, params?: UIFnPartProps) => {
    update(next?: UIFnPartProps): void;
    destroy(): void;
  };
  readonly actionParams: UIFnPartProps;
  readonly state: Readonly<AnyRecord>;
  readonly actions: Readonly<AnyRecord>;
  readonly status: string;
  readonly bridge: SveltePrimitiveBridge;
}

export interface SveltePrimitiveCompositionProps {
  readonly children?: Snippet;
  readonly render?: Snippet<[SveltePrimitiveRenderPayload]>;
  readonly ref?: HTMLElement | SVGElement | null;
}

export type SveltePrimitiveRootProps<
  TInputs extends object,
  TElement extends SvelteElementName,
> = TInputs
  & Omit<SvelteHTMLElements[TElement], keyof TInputs | 'children'>
  & SveltePrimitiveCompositionProps
  & { readonly environment?: UIFnEnvironment };

type PartArgument<TPart> = TPart extends { getProps(value: infer TValue, ...rest: unknown[]): unknown }
  ? TValue
  : TPart extends (value: infer TValue, ...rest: unknown[]) => unknown
    ? TValue
    : unknown;

/**
 * Extra element behaviour for one part (the native select's option sync),
 * kept in its own module so other parts don't bundle it.
 */
export interface SveltePartBehavior {
  /** Called with each node the part mounts; returns its cleanup. */
  attach(node: HTMLElement | SVGElement, bridge: SveltePrimitiveBridge<any>): (() => void) | undefined;
  /** Called after every state or default-content change while mounted. */
  update(node: HTMLElement | SVGElement, bridge: SveltePrimitiveBridge<any>): void;
  /** The default-content kind `Content` renders. */
  readonly contentKind: string;
  readonly Content: Component<{ content: any }>;
}

export type SveltePrimitivePartProps<
  TPart,
  TElement extends SvelteElementName,
  TMany extends boolean,
> = Omit<SvelteHTMLElements[TElement], 'children'>
  & SveltePrimitiveCompositionProps
  & (TMany extends true ? { readonly value: PartArgument<TPart> } : { readonly value?: never })
  & {
    readonly forceMount?: boolean;
    readonly container?: UIFnPortalTarget;
  };

interface StaticProjection {
  readonly snapshot: Readonly<UIFnSnapshot<AnyRecord>>;
  readonly parts: AnyRecord;
}

interface RegisteredElement {
  readonly element: HTMLElement;
  readonly portalTarget?: UIFnPortalTarget;
}

interface SvelteDomBinding {
  update?: (...args: any[]) => void;
  destroy(): void;
}

const ROOT_DOM_PROP = /^(?:aria-|data-)|^(?:id|class|className|style|title|role|tabindex|tabIndex|hidden|dir|lang|slot|inert|draggable|spellcheck|spellCheck|translate|name|type|value|checked|required|readonly|readOnly|multiple|placeholder|autocomplete|autofocus|min|max|step|accept|rows|cols|for|href|hreflang|target|rel|src|alt|width|height|viewBox|action|method|enctype|encType)$/;
const ROOT_EVENT_PROP = /^on(?::)?[a-z]/;
/** Generated ARIA attributes whose value is a list of ids of other parts. */
const GENERATED_ID_REFERENCES = ['labelledby', 'describedby', 'errormessage', 'controls'] as const;
/** Root inputs through which the app supplies ids it renders itself, per ARIA reference. */
const APP_ID_INPUTS: Readonly<Record<string, readonly string[]>> = {
  describedby: ['descriptionId', 'errorId'],
  errormessage: ['errorId'],
};
const LABELLEDBY_PROBE = '\u0000uifn-labelledby-probe';

function elementKey(part: string, value: unknown): string {
  return `${part}:${value === undefined ? '' : String(value)}`;
}

/** Whether a non-blank `aria-label` or `aria-labelledby` names the part. */
function hasAccessibleName(label: unknown, labelledby: unknown): boolean {
  return [label, labelledby].some((value) => typeof value === 'string' && value.trim() !== '');
}

/**
 * Where a primitive's reference targets can be rendered: the document or a
 * shadow root holding a connected part, or the ids of a detached tree that
 * holds one of its portals (a container the app has not attached yet),
 * indexed once each time the roots are rebuilt.
 */
type IdReferenceRoot = Document | ShadowRoot | ReadonlySet<string>;

function isRendered(id: string, roots: ReadonlyArray<IdReferenceRoot>): boolean {
  return roots.some((root) => (root instanceof Set
    ? root.has(id)
    : (root as Document | ShadowRoot).getElementById(id)?.isConnected === true));
}

/** Every id in a detached tree, including its top node's. */
function indexDetachedIds(top: Node): ReadonlySet<string> {
  const ids = new Set<string>();
  if (top instanceof Element && top.id) ids.add(top.id);
  const scope = top as ParentNode;
  if (typeof scope.querySelectorAll === 'function') {
    for (const element of Array.from(scope.querySelectorAll('[id]'))) ids.add(element.id);
  }
  return ids;
}

const EMPTY_DOM_RESOURCES: UIFnDomResourceSnapshot = Object.freeze({
  listener: 0,
  observer: 0,
  timer: 0,
  animationFrame: 0,
  layer: 0,
  focusScope: 0,
  modalLock: 0,
  positioner: 0,
  portal: 0,
  presence: 0,
  formBridge: 0,
  liveRegion: 0,
  modality: 0,
  total: 0,
});

export function splitSvelteRootProps(props: AnyRecord, inputNames: readonly string[] = []): {
  inputs: AnyRecord;
  dom: AnyRecord;
  environment?: UIFnEnvironment;
} {
  const inputs: AnyRecord = {};
  const dom: AnyRecord = {};
  let environment: UIFnEnvironment | undefined;
  const declaredInputs = new Set(inputNames);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'environment') environment = value as UIFnEnvironment | undefined;
    // Apps change a `$state` toast list in place. A copy reads every entry, so the root follows those changes, and it
    // differs from the copy passed before, which the same array would not. A spread skips an inherited `duration`.
    else if (key === 'toasts' && declaredInputs.has(key) && Array.isArray(value)) inputs[key] = value.map((toast) => ({ ...toast, duration: toast.duration }));
    else if (declaredInputs.has(key) || /^on[A-Z]/.test(key)) inputs[key] = value;
    else if (ROOT_DOM_PROP.test(key) || ROOT_EVENT_PROP.test(key)) dom[key] = value;
    else inputs[key] = value;
  }
  return { inputs, dom, environment };
}

function stableToken(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '') || 'svelte';
}

function inertScheduler() {
  let nextHandle = 0;
  return {
    now: () => 0,
    setTimeout: () => ++nextHandle,
    clearTimeout: () => undefined,
    setInterval: () => ++nextHandle,
    clearInterval: () => undefined,
    requestAnimationFrame: () => ++nextHandle,
    cancelAnimationFrame: () => undefined,
    queueMicrotask: () => undefined,
  };
}

function inputProxy<TInputs extends object>(latest: { current: TInputs }): TInputs {
  const functions = new Map<PropertyKey, (...args: unknown[]) => unknown>();
  return new Proxy({} as TInputs, {
    get(_target, key) {
      const value = (latest.current as AnyRecord)[key as string];
      if (typeof value !== 'function') return value;
      let delegate = functions.get(key);
      if (!delegate) {
        delegate = (...args: unknown[]) => {
          const current = (latest.current as AnyRecord)[key as string];
          return typeof current === 'function' ? current(...args) : undefined;
        };
        functions.set(key, delegate);
      }
      return delegate;
    },
    has(_target, key) {
      return key in latest.current;
    },
    ownKeys() {
      return Reflect.ownKeys(latest.current);
    },
    getOwnPropertyDescriptor(_target, key) {
      return key in latest.current ? { enumerable: true, configurable: true } : undefined;
    },
  });
}

function equalInput(left: unknown, right: unknown, depth = 0): boolean {
  if (Object.is(left, right)) return true;
  if (depth > 3 || !left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right)
      && left.length === right.length
      && left.every((value, index) => equalInput(value, right[index], depth + 1));
  }
  if (Object.getPrototypeOf(left) !== Object.prototype || Object.getPrototypeOf(right) !== Object.prototype) return false;
  const leftRecord = left as AnyRecord;
  const rightRecord = right as AnyRecord;
  const keys = Object.keys(leftRecord);
  return keys.length === Object.keys(rightRecord).length
    && keys.every((key) => equalInput(leftRecord[key], rightRecord[key], depth + 1));
}

function inputChanged(key: string, previous: unknown, next: unknown): boolean {
  if (typeof previous === 'function' || typeof next === 'function') {
    return !/^on[A-Z]/.test(key) && !Object.is(previous, next);
  }
  return !equalInput(previous, next);
}

export class SveltePrimitiveBridge<TInputs extends object = AnyRecord> {
  private readonly listeners = new Set<() => void>();
  private readonly elements = new Map<string, RegisteredElement>();
  /** The live portal handles of the current DOM ownership, by portal node. */
  private portalHandles: ReadonlyMap<HTMLElement, UIFnPortalHandle> = new Map();
  private readonly latestInputs: { current: TInputs };
  private readonly proxiedInputs: TInputs;
  private current: AnyController | null = null;
  private releaseController: (() => void) | null = null;
  private releaseDom: (() => void) | null = null;
  private staticProjection: StaticProjection | null = null;
  private live = false;
  private destroyed = false;
  private generation = 0;
  private controllerDestroyCount = 0;
  private domGeneration = 0;
  private domDestroyCount = 0;
  private lastDomResources = EMPTY_DOM_RESOURCES;
  private domRefreshQueued = false;
  private domRefreshEpoch = 0;
  private domCommitQueued = false;
  private domBindings: readonly SvelteDomBinding[] = [];
  private commitFocus: SvelteCommitFocusHandle | null = null;
  private idReferencesConsulted = false;
  private idReferenceRefreshQueued = false;
  private idReferenceRoots: ReadonlyArray<IdReferenceRoot> | null | undefined = undefined;
  /**
   * Per part (keyed like registered elements), whether each target id its last
   * projection looked up was rendered; the refresh emits only on a change.
   */
  private readonly idReferenceSources = new Map<object | string, Map<string, boolean>>();
  private projectedWithRoots = false;
  /**
   * The controls mounted in this field (Field.Control or an Input inside it),
   * in claim order; the first is the field's control.
   */
  private readonly fieldClaimants: Array<{ readonly owner: object; readonly name: string }> = [];
  private readonly fieldClaimantsWarned = new WeakSet<object>();
  private fieldDuplicateCheckQueued = false;
  /** The field control's own id when it differs from the generated control id. */
  private fieldControlId: string | null = null;
  private idReferenceChangePending = false;
  private nameCheckQueued = false;
  private missingNameWarned = false;

  constructor(
    readonly definition: SveltePrimitiveDefinition<TInputs>,
    inputs: TInputs,
    private readonly environment: UIFnEnvironment,
  ) {
    this.latestInputs = { current: inputs };
    this.proxiedInputs = inputProxy(this.latestInputs);
    if (definition.kind === 'interactive-controller') this.current = this.create(false);
    else this.projectStatic();
  }

  private scopedEnvironment(live: boolean): UIFnEnvironment {
    const root = () => this.getElement(this.definition.rootPart);
    const token = stableToken(String(this.environment.hydrationSeed ?? this.environment.scopeId ?? this.definition.name));
    return {
      ...this.environment,
      mode: this.environment.mode ?? (live ? 'production' : 'test'),
      scopeId: this.environment.scopeId ?? token,
      hydrationSeed: this.environment.hydrationSeed ?? token,
      root,
      ownerDocument: (candidate) => (candidate as HTMLElement | null)?.ownerDocument ?? null,
      ownerWindow: (document) => (document as Document | null)?.defaultView ?? null,
      generateId: this.environment.generateId ?? ((scope) => `${scope}-${token}`),
      scheduler: live ? this.environment.scheduler : inertScheduler(),
      now: live ? this.environment.now : () => 0,
    };
  }

  private create(live: boolean): AnyController {
    const factory = this.definition.createController;
    if (!factory) throw new TypeError(`${this.definition.name} has no controller factory.`);
    this.generation += 1;
    return factory(this.proxiedInputs, this.scopedEnvironment(live));
  }

  private destroyCurrent(): void {
    if (!this.current) return;
    this.current.destroy();
    this.current = null;
    this.controllerDestroyCount += 1;
  }

  private projectStatic(): void {
    const contract = this.definition.contract;
    if (!contract) throw new TypeError(`${this.definition.name} has no static contract.`);
    const inputs = this.latestInputs.current as AnyRecord;
    const state = contract.getState(inputs);
    this.generation += 1;
    this.staticProjection = {
      snapshot: Object.freeze({ version: this.generation, status: 'idle', state }),
      parts: contract.getParts(inputs, {
        scopeId: String(this.environment.scopeId ?? this.environment.hydrationSeed ?? this.definition.name),
      }),
    };
  }

  private activate(): void {
    if (this.definition.kind !== 'interactive-controller' || this.live || this.destroyed) return;
    this.releaseController?.();
    this.releaseController = null;
    this.destroyCurrent();
    this.current = this.create(true);
    this.releaseCommitFocus();
    this.commitFocus = this.definition.commitFocus?.(this, this.current) ?? null;
    this.releaseController = this.current.subscribe(() => {
      this.emit();
      this.commitFocus?.changed();
    }, { emitInitial: false });
    this.live = true;
    this.refreshDomOwnership();
  }

  /**
   * Promote the deterministic pre-DOM projection to the live browser
   * controller before compound children read their first part props.
   *
   * Svelte initializes child actions before root effects run. Waiting for the
   * first subscription would therefore let children retain handlers and refs
   * from the destroyed pre-DOM controller during hydration.
   */
  connect(): void {
    this.activate();
  }

  private deactivate(): void {
    if (this.definition.kind !== 'interactive-controller' || !this.live) return;
    this.releaseDom?.();
    this.releaseDom = null;
    this.releaseController?.();
    this.releaseController = null;
    this.releaseCommitFocus();
    this.destroyCurrent();
    this.live = false;
  }

  private releaseCommitFocus(): void {
    this.commitFocus?.destroy();
    this.commitFocus = null;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    if (this.destroyed) throw new TypeError(`${this.definition.name} bridge is destroyed.`);
    const firstSubscriber = this.listeners.size === 0;
    this.activate();
    // connect() may have promoted the controller before the root action was
    // registered. The first effect subscription is the first point where the
    // committed root can be acquired synchronously.
    if (firstSubscriber && this.live) this.refreshDomOwnership();
    this.listeners.add(listener);
    listener();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.deactivate();
    };
  };

  private emit(): void {
    this.listeners.forEach((listener) => listener());
  }

  readonly getSnapshot = (): Readonly<UIFnSnapshot<AnyRecord>> => {
    if (this.current) return this.current.getSnapshot();
    if (this.staticProjection) return this.staticProjection.snapshot;
    if (this.definition.kind === 'interactive-controller' && !this.destroyed) {
      this.current = this.create(false);
      return this.current.getSnapshot();
    }
    throw new TypeError(`${this.definition.name} has no current projection.`);
  };

  getGeneration(): number { return this.generation; }
  getLifecycleCounters(): Readonly<{
    controllerGeneration: number;
    controllerDestroyCount: number;
    activeControllers: number;
    domGeneration: number;
    domDestroyCount: number;
    registeredElements: number;
    subscribers: number;
  }> {
    return Object.freeze({
      controllerGeneration: this.generation,
      controllerDestroyCount: this.controllerDestroyCount,
      activeControllers: this.current ? 1 : 0,
      domGeneration: this.domGeneration,
      domDestroyCount: this.domDestroyCount,
      registeredElements: this.elements.size,
      subscribers: this.listeners.size,
    });
  }
  getController(): AnyController | null { return this.current; }
  getInputs(): Readonly<TInputs> { return this.latestInputs.current; }
  getDomResources(): Readonly<UIFnDomResourceSnapshot> { return this.lastDomResources; }
  getActions(): AnyRecord { return this.current?.actions ?? {}; }
  getStatus(): string { return this.current?.status ?? this.staticProjection?.snapshot.status ?? 'idle'; }

  update(inputs: TInputs): void {
    if (this.destroyed) return;
    const previous = this.latestInputs.current as AnyRecord;
    const next = inputs as AnyRecord;
    const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
    const currentState = this.current?.getState() ?? {};
    const changedKeys = [...keys]
      .filter((key) => inputChanged(key, previous[key], next[key]))
      .filter((key) => !(
        // A Toolbar's items state also marks what the DOM hides or disables, so equal state does not mean equal input.
        !(this.definition.name === 'Toolbar' && key === 'items')
        // A ScrollArea without dir reports the default direction, but only an explicit one reaches the DOM.
        && !(this.definition.name === 'ScrollArea' && key === 'dir')
        && Object.prototype.hasOwnProperty.call(currentState, key)
        && equalInput(currentState[key], next[key])
      ));
    this.latestInputs.current = inputs;
    if (changedKeys.length === 0) return;
    if (this.definition.kind === 'typed-static-contract') {
      this.projectStatic();
      this.emit();
      return;
    }
    const previousVersion = this.current?.getSnapshot().version;
    this.current?.update(Object.fromEntries(changedKeys.map((key) => [key, next[key]])) as Partial<AnyRecord>);
    if (this.current?.getSnapshot().version === previousVersion) this.emit();
  }

  /**
   * Project a part's props. `source` identifies the rendering part instance
   * (a Svelte part passes a token it releases on destroy) so its tracked
   * reference targets follow the instance across node replacements and value
   * changes; without one the part and value identify it, and its entry goes
   * when that element unregisters.
   */
  getPartProps(part: string, value: unknown, userProps: UIFnPartProps, source?: object): UIFnPartProps {
    let project: (props: UIFnPartProps) => UIFnPartProps;
    if (this.staticProjection) {
      const projected = this.staticProjection.parts[part];
      const generated = typeof projected === 'function'
        ? projected(value)
        : projected;
      if (!generated) throw new TypeError(`${this.definition.name}.${part} is absent from the public static contract.`);
      project = (props) => mergePartProps(generated as UIFnPartProps, props);
    } else {
      const controllerPart = this.current?.parts[part] as { getProps(...args: unknown[]): UIFnPartProps } | undefined;
      if (!controllerPart) throw new TypeError(`${this.definition.name}.${part} is absent from the public core controller.`);
      project = (props) => (value === undefined ? controllerPart.getProps(props) : controllerPart.getProps(value, props));
    }
    let projected = project(userProps);
    if (this.definition.fieldRole === 'field') projected = this.projectFieldControlClaim(part, projected, userProps, source);
    const reconciled = this.reconcileIdReferences(projected, userProps, project, source ?? elementKey(part, value));
    if (part === this.definition.namedPart && !hasAccessibleName(reconciled.aria?.label, reconciled.aria?.labelledby)) {
      this.scheduleNameCheck(part);
    }
    return reconciled;
  }

  /** The generated id of a part of the controller. */
  getPartId(part: string): string | undefined {
    return (this.current?.parts[part] as { getProps(): UIFnPartProps } | undefined)?.getProps().id;
  }

  /**
   * Warn once, in development mode, when the part is still mounted without a
   * name after the current render settles. The element is read rather than the
   * projection, so a name a custom renderer writes on it counts. A label that
   * mounted in the same render names the part only after the queued reference
   * refresh, which then takes over the check.
   */
  scheduleNameCheck(part: string): void {
    if (part !== this.definition.namedPart || !DEV || (this.environment.mode ?? 'development') !== 'development'
      || this.missingNameWarned || this.nameCheckQueued) return;
    if (typeof globalThis.document === 'undefined') return;
    this.nameCheckQueued = true;
    globalThis.queueMicrotask(() => {
      this.nameCheckQueued = false;
      if (this.idReferenceRefreshQueued) return;
      const element = this.destroyed ? null : this.getElement(part);
      if (!element?.isConnected) return;
      if (hasAccessibleName(element.getAttribute('aria-label'), element.getAttribute('aria-labelledby'))) return;
      // The browser associates a wrapping label with its first labelable descendant,
      // which can be the switch's hidden checkbox. Check the control's own labels.
      if (Array.from((element as HTMLButtonElement).labels ?? []).some((label) => label.textContent?.trim())) return;
      this.missingNameWarned = true;
      const name = `${this.definition.name}.${part[0]!.toUpperCase()}${part.slice(1)}`;
      this.warn(
        'UIFN_ACCESSIBLE_NAME_MISSING',
        part,
        `${name} has no accessible name. Render ${this.definition.name}.Label, or set aria-label or aria-labelledby on ${name}.`,
        undefined,
        true,
      );
    });
  }

  /** Report through the environment's `warn`, and on the console in development mode. */
  private warn(
    code: string, part: string, message: string, details?: Readonly<Record<string, unknown>>,
    logToConsole = this.environment.mode === 'development',
  ): void {
    this.environment.warn?.({ code, component: this.definition.name, part, message, ...(details ? { details } : {}) });
    if (logToConsole) console.warn(`[uifn] ${message}`);
  }

  /**
   * Claim this field for a control. The first mounted claimant (in render
   * order, so the same on the server and the client) is the field's control;
   * when it is released the next one takes over. A claimant that still shares
   * the field once the current render settles is reported through the
   * environment's `warn`, and on the console in development mode, so a control
   * replaced by another (a keyed remount or an `{#if}` swap) is not reported.
   */
  claimFieldControl(owner: object, name: string): void {
    if (this.fieldClaimants.some((claimant) => claimant.owner === owner)) return;
    this.fieldClaimants.push({ owner, name });
    if (this.fieldClaimants.length < 2) return;
    // A server render never replaces a control, and tears down before a microtask runs: report now.
    if (typeof globalThis.document === 'undefined') this.reportFieldDuplicates();
    else this.scheduleFieldDuplicateCheck();
  }

  isFieldControlOwner(owner: object): boolean {
    return this.fieldClaimants[0]?.owner === owner;
  }

  /** The field control's element id; the field's label follows it when it is not the generated control id. */
  setFieldControlId(owner: object, id: string | null): void {
    if (!this.isFieldControlOwner(owner) || id === this.fieldControlId) return;
    this.fieldControlId = id;
    this.emit();
  }

  releaseFieldControl(owner: object): void {
    this.releaseIdReferenceSource(owner);
    const index = this.fieldClaimants.findIndex((claimant) => claimant.owner === owner);
    if (index < 0) return;
    this.fieldClaimants.splice(index, 1);
    if (index !== 0) return;
    // The next claimant becomes the control and re-projects with the field's binding.
    this.fieldControlId = null;
    if (!this.destroyed) this.emit();
  }

  private scheduleFieldDuplicateCheck(): void {
    if (this.fieldDuplicateCheckQueued) return;
    this.fieldDuplicateCheckQueued = true;
    globalThis.queueMicrotask(() => {
      this.fieldDuplicateCheckQueued = false;
      this.reportFieldDuplicates();
    });
  }

  private reportFieldDuplicates(): void {
    const [control, ...refused] = this.fieldClaimants;
    for (const claimant of refused) {
      if (this.fieldClaimantsWarned.has(claimant.owner)) continue;
      this.fieldClaimantsWarned.add(claimant.owner);
      this.warnFieldControlDuplicate(control!.name, claimant.name);
    }
  }

  private warnFieldControlDuplicate(control: string, refused: string): void {
    const message = `${refused} is not used as the ${this.definition.name}'s control: ${control} was rendered first. Render one control per ${this.definition.name}.`;
    this.warn('UIFN_FIELD_CONTROL_DUPLICATE', 'control', message, { control, refused });
  }

  /**
   * The label names the claimed control's own id. The control part's id and
   * describing references belong to the claimed control: a Field.Control that
   * lost the claim renders without them, so no id is duplicated.
   */
  private projectFieldControlClaim(part: string, props: UIFnPartProps, userProps: UIFnPartProps, source: object | undefined): UIFnPartProps {
    // An app's own `for` on the label wins; only the generated target follows the control.
    const ownFor = (userProps.attributes as Record<string, unknown> | undefined)?.for;
    if (part === 'label' && this.fieldControlId !== null && (ownFor === undefined || ownFor === null)) {
      return { ...props, attributes: { ...props.attributes, for: this.fieldControlId } };
    }
    const owner = this.fieldClaimants[0]?.owner;
    if (part === 'control' && owner !== undefined && source !== undefined && source !== owner) {
      const aria = { ...(props.aria as Record<string, unknown> | undefined) };
      delete aria.describedby;
      delete aria.errormessage;
      const next = { ...props, aria: aria as UIFnPartProps['aria'] };
      delete next.id;
      return next;
    }
    return props;
  }

  /**
   * Keep generated ARIA id references pointed only at rendered elements.
   *
   * An app's own value for one of these attributes is never pruned when the
   * part accepted it (core keeps the generated value of a protected key). An
   * app's own `aria-label` without `aria-labelledby` removes the generated
   * `aria-labelledby` unless the part protects that key. Ids the app passes
   * as root inputs (for example a description id) are the app's to render
   * and are kept. Once any part of this primitive is mounted, the remaining
   * generated `aria-labelledby`, `aria-describedby`, `aria-errormessage` and
   * `aria-controls` tokens whose target is not rendered are dropped; a
   * registration change re-projects the parts so a target that mounts later
   * is referenced again. Before mount (including SSR) references are kept.
   */
  private reconcileIdReferences(
    props: UIFnPartProps,
    userProps: UIFnPartProps,
    project: (props: UIFnPartProps) => UIFnPartProps,
    source: object | string,
  ): UIFnPartProps {
    const aria = props.aria as Record<string, unknown> | undefined;
    if (!aria) {
      this.idReferenceSources.delete(source);
      return props;
    }
    const userAria = (userProps.aria ?? {}) as Record<string, unknown>;
    const supplied = (key: string) => userAria[key] !== undefined && userAria[key] !== null;
    const accepted = (key: string) => supplied(key) && String(aria[key]) === String(userAria[key]);
    let next: Record<string, unknown> | null = null;
    const set = (key: string, value: unknown) => {
      next ??= { ...aria };
      if (value === undefined || value === null) delete next[key];
      else next[key] = value;
    };
    // A blank aria-label names nothing, so it leaves the generated reference alone.
    const labelText = userAria.label;
    const named = typeof labelText === 'string' ? labelText.trim() !== '' : supplied('label');
    if (named && !supplied('labelledby') && aria.labelledby !== undefined) {
      const probe = project({ ...userProps, aria: { ...userProps.aria, labelledby: LABELLEDBY_PROBE } });
      if ((probe.aria as Record<string, unknown> | undefined)?.labelledby === LABELLEDBY_PROBE) set('labelledby', undefined);
    }
    const roots = this.mountedRoots();
    const targets = new Map<string, boolean>();
    for (const key of GENERATED_ID_REFERENCES) {
      if (accepted(key)) continue;
      const current = ((next ?? aria) as Record<string, unknown>)[key];
      if (typeof current !== 'string') continue;
      this.idReferencesConsulted = true;
      if (!roots) continue;
      this.projectedWithRoots = true;
      const tokens = current.split(/\s+/).filter(Boolean);
      const kept = tokens.filter((id) => {
        if (this.isAppSuppliedId(key, id)) return true;
        const rendered = isRendered(id, roots);
        targets.set(id, rendered);
        return rendered;
      });
      if (kept.length !== tokens.length) set(key, kept.length > 0 ? kept.join(' ') : undefined);
    }
    // A read that sees a target change before the queued refresh must not hide
    // it from the subscribers that rendered the old state: refresh once more.
    const previous = this.idReferenceSources.get(source);
    if (previous && [...targets].some(([id, rendered]) => previous.has(id) && previous.get(id) !== rendered)) {
      this.idReferenceChangePending = true;
      this.scheduleIdReferenceRefresh();
    }
    if (targets.size > 0) this.idReferenceSources.set(source, targets);
    else this.idReferenceSources.delete(source);
    return next ? { ...props, aria: next as UIFnPartProps['aria'] } : props;
  }

  /**
   * The trees that hold this primitive's mounted parts; null before mount. A
   * portal that sits, still inside the container its live handle moved it
   * into, in a tree the app has not attached yet counts that tree, so references between parts inside it,
   * and to it, are kept while it is detached and need no refresh when it is
   * attached. Any other detached part (a node removed by hand while still
   * registered) counts nothing, so references to it are pruned.
   */
  private mountedRoots(): ReadonlyArray<IdReferenceRoot> | null {
    if (this.idReferenceRoots === undefined) {
      const roots = new Set<IdReferenceRoot>();
      const detachedTops = new Set<Node>();
      for (const [key, { element }] of this.elements) {
        if (element.isConnected) {
          roots.add(element.ownerDocument);
          const root = element.getRootNode();
          if (root !== element.ownerDocument && typeof (root as ShadowRoot).getElementById === 'function') {
            roots.add(root as ShadowRoot);
          }
          continue;
        }
        if (!key.startsWith('portal:')) continue;
        const handle = this.portalHandles.get(element);
        const container = handle?.mounted ? handle.target : null;
        if (container && container.contains(element)) detachedTops.add(element.getRootNode());
      }
      for (const top of detachedTops) roots.add(indexDetachedIds(top));
      this.idReferenceRoots = roots.size > 0 ? [...roots] : null;
    }
    return this.idReferenceRoots;
  }

  /** An id the app supplies for this reference through an id input (`descriptionId`, `errorId`); the app renders it. */
  private isAppSuppliedId(reference: string, id: string): boolean {
    const inputs = this.latestInputs.current as AnyRecord;
    return (APP_ID_INPUTS[reference] ?? []).some((name) => {
      const value = inputs[name];
      return typeof value === 'string' && value.split(/\s+/).includes(id);
    });
  }

  /**
   * Re-check the reference targets after a registration or DOM commit, and
   * re-project the parts only when one of them was rendered or removed (or
   * the primitive was first mounted), so the refresh never feeds itself.
   */
  /** A part instance that passed `source` to getPartProps was destroyed. */
  releaseIdReferenceSource(source: object): void {
    this.idReferenceSources.delete(source);
  }

  private scheduleIdReferenceRefresh(): void {
    this.idReferenceRoots = undefined;
    if (!this.idReferencesConsulted || this.idReferenceRefreshQueued || this.destroyed) return;
    this.idReferenceRefreshQueued = true;
    globalThis.queueMicrotask(() => {
      this.idReferenceRefreshQueued = false;
      // Portal moves land in the ownership refresh queued before this one.
      this.idReferenceRoots = undefined;
      if (this.destroyed) return;
      const roots = this.mountedRoots();
      if (!roots) return;
      // A tokenless read is tracked only while that part is registered.
      for (const source of this.idReferenceSources.keys()) {
        if (typeof source === 'string' && !this.elements.has(source)) this.idReferenceSources.delete(source);
      }
      let changed = !this.projectedWithRoots || this.idReferenceChangePending;
      this.projectedWithRoots = true;
      this.idReferenceChangePending = false;
      // Record what is observed now, so a part that does not re-project (an
      // outgoing transition, for example) cannot trigger the same refresh again.
      for (const targets of this.idReferenceSources.values()) {
        for (const [id, rendered] of targets) {
          const now = isRendered(id, roots);
          if (now !== rendered) {
            targets.set(id, now);
            changed = true;
          }
        }
      }
      // A re-projected part that is still unnamed schedules its own check. Without
      // one, a part that mounted can still have taken the native label.
      if (changed) this.emit();
      else if (this.definition.namedPart) this.scheduleNameCheck(this.definition.namedPart);
    });
  }

  registerElement(
    part: string,
    value: unknown,
    element: HTMLElement | null,
    portalTarget?: UIFnPortalTarget,
  ): void {
    if (this.destroyed) return;
    const key = elementKey(part, value);
    const previous = this.elements.get(key);
    if (element && previous?.element === element && Object.is(previous.portalTarget, portalTarget)) return;
    if (element) this.elements.set(key, { element, portalTarget });
    else {
      this.elements.delete(key);
      // A caller without a source token is tracked by part and value.
      this.idReferenceSources.delete(key);
    }
    this.scheduleDomOwnershipRefresh();
    this.scheduleIdReferenceRefresh();
  }

  private scheduleDomOwnershipRefresh(): void {
    if (this.domRefreshQueued || this.destroyed) return;
    this.domRefreshQueued = true;
    const epoch = this.domRefreshEpoch;
    globalThis.queueMicrotask(() => {
      if (this.destroyed || epoch !== this.domRefreshEpoch) return;
      this.domRefreshQueued = false;
      this.refreshDomOwnership();
    });
  }

  /**
   * Svelte actions apply controller-driven attributes after store subscribers
   * run. Re-sync the already-owned DOM services once that commit has landed.
   */
  notifyDomCommit(): void {
    if (this.domCommitQueued || this.destroyed) return;
    this.domCommitQueued = true;
    const epoch = this.domRefreshEpoch;
    globalThis.queueMicrotask(() => {
      this.domCommitQueued = false;
      if (this.destroyed || epoch !== this.domRefreshEpoch) return;
      this.domBindings.forEach((binding) => {
        // Portal and gesture handles require update arguments; controller-
        // subscribed focus, overlay, and navigation bindings expose update().
        if (binding.update?.length === 0) binding.update();
      });
      this.commitFocus?.committed();
      // A committed id change registers nothing; re-check the targets.
      this.scheduleIdReferenceRefresh();
    });
  }

  getElement(part: string, value?: unknown): HTMLElement | null {
    return this.elements.get(`${part}:${value === undefined ? '' : String(value)}`)?.element ?? null;
  }

  getElementEntries(part: string): ReadonlyArray<{ value: string; element: HTMLElement }> {
    const prefix = `${part}:`;
    return [...this.elements.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, record]) => ({ value: key.slice(prefix.length), element: record.element }));
  }

  private refreshDomOwnership(): void {
    this.domRefreshEpoch += 1;
    this.domRefreshQueued = false;
    this.releaseDom?.();
    this.releaseDom = null;
    if (this.destroyed || (this.definition.kind === 'interactive-controller' && !this.live)) return;
    const root = this.getElement(this.definition.rootPart);
    if (!root) return;
    const lease = acquireUIFnDomPlatform({ root: root.ownerDocument });
    const bindings: SvelteDomBinding[] = [];
    const portals = new Map<HTMLElement, UIFnPortalHandle>();
    const controller = this.current;
    try {
      const reset = controller?.actions.reset;
      // A file input can belong to another form than the one around the root; its own binding follows that form.
      const fileInput = this.definition.name === 'FileUpload' && this.getElement('input');
      if (typeof reset === 'function' && !fileInput) {
        bindings.push(createUIFnNativeFormResetBinding(lease.platform.scope, root, () => reset()));
      }
      for (const [key, record] of this.elements) {
        if (!key.startsWith('portal:')) continue;
        const portal = createUIFnPortal(lease.platform.scope, {
          id: record.element.id || `${this.definition.name.toLowerCase()}-${stableToken(key)}`,
          node: record.element,
          target: record.portalTarget,
          restoreOnDestroy: true,
        });
        portals.set(record.element, portal);
        bindings.push(portal);
      }
      const portalManagedExternally = this.getElement('portal') !== null;
      for (const install of this.definition.domBindings ?? []) {
        install({
          bridge: this,
          controller,
          platform: lease.platform,
          root,
          portalManagedExternally,
          lateChildRegistration: true,
          add: (binding) => bindings.push(binding),
        });
      }
    } catch (error) {
      bindings.reverse().forEach((binding) => binding.destroy());
      lease.release();
      throw error;
    }
    let active = true;
    this.domGeneration += 1;
    this.domBindings = bindings;
    this.portalHandles = portals;
    this.idReferenceRoots = undefined;
    this.releaseDom = () => {
      if (!active) return;
      active = false;
      this.domDestroyCount += 1;
      this.domBindings = [];
      if (this.portalHandles === portals) this.portalHandles = new Map();
      this.idReferenceRoots = undefined;
      bindings.reverse().forEach((binding) => binding.destroy());
      lease.release();
      this.lastDomResources = Object.freeze({ ...lease.platform.scope.resources() });
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.domRefreshEpoch += 1;
    this.domRefreshQueued = false;
    this.domCommitQueued = false;
    this.releaseCommitFocus();
    this.domBindings = [];
    this.releaseDom?.();
    this.releaseDom = null;
    this.releaseController?.();
    this.releaseController = null;
    this.destroyCurrent();
    this.listeners.clear();
    this.elements.clear();
    this.idReferenceSources.clear();
    this.live = false;
  }
}
