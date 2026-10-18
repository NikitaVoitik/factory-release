import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { cn } from "@/lib/utils";

/** A titled Card used for every panel on the console. Content renders flush so lists can bleed. */
export function SectionCard(props: {
  title: string;
  count?: number;
  description?: string;
  action?: React.ReactNode;
  className?: string;
  contentClassName?: string;
  children: React.ReactNode;
}) {
  return (
    <Card className={cn("gap-0 pb-0", props.className)}>
      <CardHeader className="border-b">
        <CardTitle>
          <h2 className="flex items-center gap-2 font-heading text-xs font-bold tracking-wider uppercase">
            {props.title}
            {props.count !== undefined && <Badge variant="secondary">{props.count}</Badge>}
          </h2>
        </CardTitle>
        {props.description && <CardDescription>{props.description}</CardDescription>}
        {props.action && <CardAction>{props.action}</CardAction>}
      </CardHeader>
      <CardContent className={cn("px-0", props.contentClassName)}>{props.children}</CardContent>
    </Card>
  );
}

export function InlineEmpty(props: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  description?: string;
}) {
  return (
    <Empty className="gap-3 border-0 p-6 md:p-6">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <props.icon />
        </EmptyMedia>
        <EmptyTitle>{props.title}</EmptyTitle>
        {props.description && <EmptyDescription>{props.description}</EmptyDescription>}
      </EmptyHeader>
    </Empty>
  );
}
