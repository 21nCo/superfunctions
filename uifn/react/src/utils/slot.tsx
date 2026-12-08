import React from 'react';
import { createUIFnError } from '@uifn/core/errors';

type AnyProps = Record<string, unknown>;

export interface SlotProps extends React.HTMLAttributes<HTMLElement> {
  children?: React.ReactNode;
}

export function composeReactRefs<T>(...refs: Array<React.Ref<T> | undefined>) {
  return (node: T | null) => {
    refs.forEach((ref) => {
      if (typeof ref === 'function') {
        ref(node);
      } else if (ref) {
        (ref as React.MutableRefObject<T | null>).current = node;
      }
    });
  };
}

function mergeProps(slotProps: AnyProps, childProps: AnyProps): AnyProps {
  const merged: AnyProps = { ...childProps };

  Object.keys(slotProps).forEach((propName) => {
    const slotValue = slotProps[propName];
    const childValue = childProps[propName];
    const isHandler = /^on[A-Z]/.test(propName);
    // A prop the part leaves unset keeps the child's own value (for example
    // the role of a custom element rendered through asChild).
    if (slotValue === undefined) return;

    if (isHandler && typeof slotValue === 'function' && typeof childValue === 'function') {
      merged[propName] = (...args: unknown[]) => {
        (childValue as (...params: unknown[]) => void)(...args);
        const event = args[0] as { defaultPrevented?: boolean } | undefined;
        if (!event?.defaultPrevented) {
          (slotValue as (...params: unknown[]) => void)(...args);
        }
      };
      return;
    }

    if (propName === 'style' && typeof slotValue === 'object' && slotValue) {
      merged[propName] = {
        ...(childValue as object),
        ...(slotValue as object),
      };
      return;
    }

    if (propName === 'className') {
      merged[propName] = [childValue, slotValue].filter(Boolean).join(' ');
      return;
    }

    merged[propName] = slotValue;
  });

  return merged;
}

function intrinsicRole(type: string, props: AnyProps): string | null {
  if (type === 'a' && typeof props.href === 'string') return 'link';
  if (type === 'button') return 'button';
  if (type === 'select') return props.multiple ? 'listbox' : 'combobox';
  if (type === 'textarea') return 'textbox';
  if (type === 'input') {
    const inputType = String(props.type ?? 'text');
    if (inputType === 'checkbox') return 'checkbox';
    if (inputType === 'radio') return 'radio';
    if (inputType === 'range') return 'slider';
    if (inputType === 'number') return 'spinbutton';
    if (!['hidden', 'button', 'submit', 'reset', 'image', 'file', 'color', 'date', 'time'].includes(inputType)) return 'textbox';
  }
  return null;
}

function supportsNativeDisabled(type: string): boolean {
  return ['button', 'fieldset', 'input', 'optgroup', 'option', 'select', 'textarea'].includes(type);
}

const TYPED_ELEMENTS = new Set(['button', 'input']);
const FORM_ACTION_INPUT_TYPES = new Set(['submit', 'reset', 'image']);

function preserveIntrinsicSemantics(child: React.ReactElement<AnyProps>, props: AnyProps): AnyProps {
  if (typeof child.type !== 'string') return props;
  const merged = { ...props };
  if (child.props.role === undefined && intrinsicRole(child.type, child.props)) delete merged.role;
  // The element decides what a button-like part means: an `<input>` keeps its
  // own kind (`type="checkbox"`), and an element with no `type` attribute (a
  // `<span>`) is given the button role instead of a dead `type`. A `<button>`
  // child, or an input that would submit or reset a form, still takes the
  // part's type, so a trigger never submits.
  // Only a button-like part's `type="button"` gives way; a part's other input
  // types (a hidden checkbox) are its own contract.
  if (merged.type === 'button') {
    const childType = child.props.type === undefined ? undefined : String(child.props.type).toLowerCase();
    if (child.type === 'input') {
      if (childType !== undefined && !FORM_ACTION_INPUT_TYPES.has(childType)) merged.type = child.props.type;
    } else if (!TYPED_ELEMENTS.has(child.type)) {
      delete merged.type;
      if (merged.role === undefined && !intrinsicRole(child.type, child.props)) merged.role = 'button';
    }
  }
  if (merged.disabled === true && !supportsNativeDisabled(child.type)) {
    delete merged.disabled;
    merged['aria-disabled'] = true;
    merged.tabIndex = -1;
    const block = (event: { preventDefault(): void; stopPropagation(): void }) => {
      event.preventDefault();
      event.stopPropagation();
    };
    merged.onClick = block;
    merged.onKeyDown = (event: { key?: string; preventDefault(): void; stopPropagation(): void }) => {
      if (event.key === 'Enter' || event.key === ' ') block(event);
    };
  }
  return merged;
}

export const Slot = React.forwardRef<HTMLElement, SlotProps>((props, forwardedRef) => {
  const { children, ...slotProps } = props;

  const child = React.isValidElement(children) ? children as React.ReactElement<AnyProps> : null;
  const childRef = child
    ? (child.props as AnyProps & { ref?: React.Ref<HTMLElement> }).ref
      ?? (child as unknown as { ref?: React.Ref<HTMLElement> }).ref
    : undefined;
  const mergedRef = React.useMemo(() => composeReactRefs(forwardedRef, childRef), [forwardedRef, childRef]);

  if (!child) {
    return React.Children.count(children) > 1 ? React.Children.only(children) : null;
  }

  const childType = child.type as unknown as {
    readonly $$typeof?: symbol;
    readonly prototype?: { readonly isReactComponent?: unknown };
  };
  const canReceiveRef = typeof child.type !== 'function'
    || childType.$$typeof === Symbol.for('react.forward_ref')
    || Boolean(childType.prototype?.isReactComponent);
  if (forwardedRef && !canReceiveRef) {
    throw createUIFnError({
      code: 'UIFN_PART_REF_LOST',
      package: '@uifn/react',
      component: 'Slot',
      message: 'asChild and render targets MUST forward the primitive part ref.',
      details: { childType: typeof child.type === 'function' ? child.type.name || 'anonymous' : String(child.type) },
    });
  }

  const merged = preserveIntrinsicSemantics(
    child,
    mergeProps(slotProps as AnyProps, child.props as AnyProps),
  );
  return React.cloneElement(child, {
    ...merged,
    ref: mergedRef,
  });
});

Slot.displayName = 'Slot';

export const Slottable = ({ children }: { children: React.ReactNode }) => <>{children}</>;
