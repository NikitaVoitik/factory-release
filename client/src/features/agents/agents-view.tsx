"use client";

import { Bot, Clock3, ShieldCheck } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { InlineEmpty, SectionCard } from "@/components/section-card";
import { StatusBadge } from "@/components/status-badge";
import { ConsoleState } from "@/features/factory/console-state";
import type { ControlAgent, ControlSnapshot } from "@/lib/contracts";

export function AgentsView() {
  return <ConsoleState>{(snapshot) => <Agents snapshot={snapshot} />}</ConsoleState>;
}

function Agents(props: { snapshot: ControlSnapshot }) {
  return (
    <>
      <Alert>
        <ShieldCheck />
        <AlertDescription>
          Settings shown here are loaded from the Factory runtime. Editing roles and installing new
          connectors will be added when their management APIs are available.
        </AlertDescription>
      </Alert>
      <div className="grid gap-4 lg:grid-cols-2">
        {props.snapshot.agents.map((agent) => (
          <AgentCard key={agent.name} agent={agent} />
        ))}
      </div>
      <SectionCard title="Saved conversations" description="Session state retained by Factory">
        {props.snapshot.conversations.length ? (
          <ItemGroup>
            {props.snapshot.conversations.map((session) => (
              <Item key={session.id} size="sm">
                <ItemMedia className="size-8 bg-muted text-muted-foreground">
                  <Bot className="size-4" />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>{session.agentName}</ItemTitle>
                  <ItemDescription className="font-mono text-[11px]">
                    {session.id.slice(0, 8)} · {session.runtime === "cloud" ? "Cloud" : "QA worker"}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <StatusBadge status={session.status} />
                </ItemActions>
              </Item>
            ))}
          </ItemGroup>
        ) : (
          <InlineEmpty icon={Clock3} title="No saved sessions have been recorded" />
        )}
      </SectionCard>
    </>
  );
}

function AgentCard(props: { agent: ControlAgent }) {
  const agent = props.agent,
    settings = [
      ["Model", agent.model ?? "Provider default"],
      ["Reasoning", agent.reasoningEffort ?? "Provider default"],
      ["Workspace", agent.workspace ?? "Not configured"],
    ];

  return (
    <Card>
      <CardHeader>
        <span className="mb-2 flex size-9 items-center justify-center bg-muted text-muted-foreground">
          <Bot className="size-4" />
        </span>
        <CardTitle>
          <h2 className="text-sm font-semibold">{agent.label}</h2>
        </CardTitle>
        <CardDescription>{agent.description}</CardDescription>
        <CardAction>
          <StatusBadge status={agent.available ? "configured" : "unavailable"} />
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <dl className="grid grid-cols-2 gap-3 border-t pt-4 sm:grid-cols-3">
          {settings.map(([label, value]) => (
            <div key={label} className="flex flex-col gap-1">
              <dt className="font-mono text-[11px] tracking-wider text-muted-foreground uppercase">
                {label}
              </dt>
              <dd className="break-words">{value}</dd>
            </div>
          ))}
        </dl>
        {agent.invocations.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {agent.invocations.map((invocation) => (
              <Badge key={invocation} variant="secondary">
                {invocation.replaceAll("structured-", "")}
              </Badge>
            ))}
          </div>
        )}
      </CardContent>
      <CardFooter className="flex-col items-start gap-1">
        <span className="font-medium">Enabled connectors</span>
        <span className="text-muted-foreground">
          {agent.mcps.length ? agent.mcps.join(", ") : "No role-specific connectors enabled"}
        </span>
        {agent.plugins.length > 0 && (
          <span className="text-muted-foreground">{agent.plugins.join(", ")}</span>
        )}
      </CardFooter>
    </Card>
  );
}
