/** A link that opens outside the console. Pass it to a component's `render` prop to keep its styling. */
export function ExternalAnchor({
  children,
  ...props
}: Omit<React.ComponentProps<"a">, "target" | "rel">) {
  return (
    <a {...props} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}
