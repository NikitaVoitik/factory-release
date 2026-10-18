export function SectionTitle(props: { children: React.ReactNode }) {
  return (
    <h3 className="font-heading text-[11px] font-bold tracking-wider text-muted-foreground uppercase">
      {props.children}
    </h3>
  );
}

export function FactList(props: { facts: [string, string][] }) {
  return (
    <dl className="grid grid-cols-2 gap-4">
      {props.facts.map(([label, value]) => (
        <div key={label} className="flex flex-col gap-1">
          <dt className="font-mono text-[11px] tracking-wider text-muted-foreground uppercase">
            {label}
          </dt>
          <dd className="text-[13px] font-medium">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
