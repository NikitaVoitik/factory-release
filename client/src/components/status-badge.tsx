import { Badge } from "@/components/ui/badge";
import { statusLabel, statusTone, type StatusTone } from "@/features/factory/format";
import { cn } from "@/lib/utils";

const toneClasses: Record<StatusTone, string> = {
  active: "border-active/30 bg-active/10 text-active",
  qa: "border-info/30 bg-info/10 text-info",
  success: "border-success/30 bg-success/10 text-success",
  warning: "border-warning/30 bg-warning/10 text-warning",
  neutral: "border-border bg-muted text-muted-foreground",
};

export const toneSurface: Record<StatusTone, string> = {
  active: "bg-active/10 text-active",
  qa: "bg-info/10 text-info",
  success: "bg-success/10 text-success",
  warning: "bg-warning/10 text-warning",
  neutral: "bg-muted text-muted-foreground",
};

export function StatusBadge(props: { status: string; className?: string }) {
  return (
    <Badge variant="outline" className={cn(toneClasses[statusTone(props.status)], props.className)}>
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      {statusLabel(props.status)}
    </Badge>
  );
}

export function StatusDot(props: { online: boolean; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block size-1.5 shrink-0 rounded-full",
        props.online ? "bg-success ring-3 ring-success/20" : "bg-muted-foreground/60",
        props.className,
      )}
    />
  );
}
