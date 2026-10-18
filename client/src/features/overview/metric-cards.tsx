"use client";

import { Activity, AlertTriangle, CheckCircle2, Inbox } from "lucide-react";
import { Card, CardAction, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { toneSurface } from "@/components/status-badge";
import type { StatusTone } from "@/features/factory/format";
import type { ControlSnapshot } from "@/lib/contracts";
import { cn } from "@/lib/utils";

export function MetricCards(props: { counts: ControlSnapshot["counts"] }) {
  const metrics: {
    label: string;
    value: number;
    icon: React.ComponentType<{ className?: string }>;
    tone: StatusTone;
  }[] = [
    { label: "Active attempts", value: props.counts.active, icon: Activity, tone: "active" },
    { label: "In the queue", value: props.counts.queued, icon: Inbox, tone: "neutral" },
    {
      label: "Need attention",
      value: props.counts.attention,
      icon: AlertTriangle,
      tone: "warning",
    },
    { label: "QA passed", value: props.counts.passed, icon: CheckCircle2, tone: "success" },
  ];

  return (
    <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
      {metrics.map((metric) => (
        <Card key={metric.label} size="sm">
          <CardHeader>
            <CardDescription className="font-mono text-[11px] tracking-wider uppercase">
              {metric.label}
            </CardDescription>
            <CardTitle className="font-heading text-2xl font-bold tabular-nums group-data-[size=sm]/card:text-2xl">
              {metric.value}
            </CardTitle>
            <CardAction>
              <span
                className={cn("flex size-8 items-center justify-center", toneSurface[metric.tone])}
              >
                <metric.icon className="size-4" />
              </span>
            </CardAction>
          </CardHeader>
        </Card>
      ))}
    </div>
  );
}
