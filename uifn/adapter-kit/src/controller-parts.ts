import type { UIFnPartProps } from '@uifn/core/parts';

/** Project controller props and optionally use a native label-to-control association. */
export function projectControllerPartProps(
  primitive: string,
  parts: Readonly<Record<string, unknown>> | undefined,
  part: string,
  value: unknown,
  userProps: UIFnPartProps,
  nativeLabelAssociation = false,
): UIFnPartProps {
  const getPart = (name: string) => {
    const controllerPart = parts?.[name] as { getProps(...args: unknown[]): UIFnPartProps } | undefined;
    if (!controllerPart) throw new TypeError(`${primitive}.${name} is absent from the public core controller.`);
    return controllerPart;
  };
  const controllerPart = getPart(part);
  const props = value === undefined ? controllerPart.getProps(userProps) : controllerPart.getProps(value, userProps);
  if (!nativeLabelAssociation) return props;

  if (part === 'label') {
    return { ...props, attributes: { for: getPart('control').getProps({}).id, ...props.attributes } };
  }
  if (part !== 'control' || userProps.aria?.labelledby != null) return props;
  return { ...props, aria: { ...props.aria, labelledby: undefined } };
}
