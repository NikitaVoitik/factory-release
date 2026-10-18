"use client";

import { BookOpen, FileCheck2, GitFork, MessageSquare, ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardAction,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item";
import { SectionCard } from "@/components/section-card";
import { UserAvatar } from "@/components/nav-user";
import { ConsoleState } from "@/features/factory/console-state";
import type { ControlSnapshot } from "@/lib/contracts";
import { cn } from "@/lib/utils";

export function ConnectionsView(props: { user: { name: string; email: string } }) {
  return (
    <ConsoleState>
      {(snapshot) => <Connections snapshot={snapshot} user={props.user} />}
    </ConsoleState>
  );
}

function Connections(props: { snapshot: ControlSnapshot; user: { name: string; email: string } }) {
  const connections = props.snapshot.connections;

  return (
    <>
      <div className="grid gap-4 lg:grid-cols-2">
        <ConnectionCard
          icon={MessageSquare}
          name="Slack"
          description="Messages and thread attachments enter the Factory here."
          connected={connections.slack}
          detail="Workspace access and bot scopes are managed in the Slack app."
        />
        <ConnectionCard
          icon={BookOpen}
          name="Notion"
          description="Task status changes drive implementation and QA."
          connected={connections.notion}
          detail="Prepped runs candidate QA. In QA verifies staging. QA Failed requests implementation."
        />
        <ConnectionCard
          icon={FileCheck2}
          name="Evidence storage"
          description="Verified reports and artifacts are retained in S3."
          connected={connections.evidence}
          detail="Open a task’s Evidence tab to inspect package warnings, checks and Notion delivery."
        />
        <ConnectionCard
          icon={GitFork}
          name="GitHub"
          description="Factory reads linked PRs and publishes implementation work."
          connected={null}
          detail={
            connections.github +
            ". Dedicated GitHub App identity and Slack account linking are not configured through this API yet."
          }
        />
      </div>
      <SectionCard
        title="Workspace access"
        description="Verified @example.com Google Workspace accounts can sign in and use the supported controls."
        action={<ShieldCheck className="size-4 text-muted-foreground" />}
        className="max-w-2xl"
      >
        <Item size="sm">
          <UserAvatar name={props.user.name} className="size-8 rounded-none" />
          <ItemContent>
            <ItemTitle>{props.user.name}</ItemTitle>
            <ItemDescription>{props.user.email}</ItemDescription>
          </ItemContent>
          <ItemActions>
            <Badge variant="outline">Operator</Badge>
          </ItemActions>
        </Item>
      </SectionCard>
    </>
  );
}

function ConnectionCard(props: {
  icon: React.ComponentType<{ className?: string }>;
  name: string;
  description: string;
  connected: boolean | null;
  detail: string;
}) {
  return (
    <Card>
      <CardHeader>
        <span className="mb-2 flex size-9 items-center justify-center bg-muted text-muted-foreground">
          <props.icon className="size-4" />
        </span>
        <CardTitle>
          <h2 className="text-sm font-semibold">{props.name}</h2>
        </CardTitle>
        <CardDescription>{props.description}</CardDescription>
        <CardAction>
          <Badge
            variant="outline"
            className={cn(props.connected && "border-success/30 bg-success/10 text-success")}
          >
            {props.connected === null
              ? "Runtime managed"
              : props.connected
                ? "Configured"
                : "Not configured"}
          </Badge>
        </CardAction>
      </CardHeader>
      <CardFooter className="mt-auto text-muted-foreground">{props.detail}</CardFooter>
    </Card>
  );
}
