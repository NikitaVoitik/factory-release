"use client";

import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from "@/components/ui/item";
import { StatusBadge } from "@/components/status-badge";
import { relativeTime, statusLabel } from "@/features/factory/format";
import type { ControlDetail } from "@/lib/contracts";
import { SectionTitle } from "./detail-parts";

export function ActivityTab(props: { detail: ControlDetail }) {
  const { attempts, transitions } = props.detail;

  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-col gap-2">
        <SectionTitle>Attempts</SectionTitle>
        {attempts.length === 0 ? (
          <p className="text-muted-foreground">No attempts have started.</p>
        ) : (
          <ItemGroup className="border">
            {attempts.map((attempt) => (
              <Item key={attempt.id} size="sm">
                <ItemContent>
                  <ItemTitle>
                    {attempt.workType === "qa" ? "Quality assurance" : "Implementation"}
                  </ItemTitle>
                  <ItemDescription className="font-mono text-[11px]">
                    {attempt.id.slice(0, 8)} · {relativeTime(attempt.startedAt)}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <StatusBadge status={attempt.quarantined ? "quarantined" : attempt.status} />
                </ItemActions>
              </Item>
            ))}
          </ItemGroup>
        )}
      </section>
      <section className="flex flex-col gap-3">
        <SectionTitle>Task history</SectionTitle>
        <ol className="relative flex flex-col gap-5 border-l pl-5">
          {transitions.map((event) => (
            <li key={`${event.createdAt}-${event.eventType}`} className="relative">
              <span
                aria-hidden="true"
                className="absolute top-1 -left-[25px] size-2 rounded-full border-2 border-card bg-muted-foreground/50"
              />
              <p className="font-medium capitalize">
                {event.eventType.replaceAll(".", " ").replaceAll("_", " ")}
              </p>
              <p className="text-muted-foreground">
                {event.fromState ? statusLabel(event.fromState) + " to " : ""}
                {statusLabel(event.toState)}
              </p>
              <time className="font-mono text-[11px] text-muted-foreground">
                {new Date(event.createdAt).toLocaleString()}
              </time>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}
