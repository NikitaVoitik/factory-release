"use client";

import { ExternalAnchor } from "@/components/external-anchor";
import {
  AlertTriangle,
  CheckCircle2,
  Clock3,
  ExternalLink,
  FileCheck2,
  PlayCircle,
} from "lucide-react";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";
import { Item, ItemActions, ItemContent, ItemGroup, ItemTitle } from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { InlineEmpty } from "@/components/section-card";
import { StatusBadge } from "@/components/status-badge";
import { relativeTime, safeLink, statusLabel } from "@/features/factory/format";
import type { ControlDetail } from "@/lib/contracts";
import { cn } from "@/lib/utils";
import { SectionTitle } from "./detail-parts";

type Report = ControlDetail["reports"][number];

export function EvidenceTab(props: { reports: Report[] }) {
  if (props.reports.length === 0) {
    return (
      <InlineEmpty
        icon={FileCheck2}
        title="No evidence package yet"
        description="Completed QA reports will appear here with their verification and delivery status."
      />
    );
  }

  return (
    <div className="flex flex-col gap-6">
      {props.reports.map((report, index) => (
        <div key={report.attemptId} className="flex flex-col gap-6">
          {index > 0 && <Separator />}
          <EvidenceReport report={report} />
        </div>
      ))}
    </div>
  );
}

function EvidenceReport(props: { report: Report }) {
  const report = props.report,
    complete = report.packageStatus === "complete";

  return (
    <section className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">QA report</h3>
        <StatusBadge status={report.outcome} />
      </div>
      <p className="leading-relaxed text-muted-foreground">{report.summary}</p>
      <Alert
        className={cn(
          complete
            ? "border-success/30 bg-success/10 text-success"
            : "border-warning/30 bg-warning/10 text-warning",
        )}
      >
        {complete ? <CheckCircle2 /> : <AlertTriangle />}
        <AlertTitle>
          {complete
            ? "All evidence verified"
            : report.packageStatus === "incomplete"
              ? "Evidence package is incomplete"
              : "Evidence is unavailable"}
        </AlertTitle>
        {report.warnings.length > 0 && (
          <AlertDescription className="text-current/80">
            <ul className="list-disc pl-4">
              {report.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          </AlertDescription>
        )}
      </Alert>
      <p className="inline-flex items-center gap-1.5 text-muted-foreground">
        {report.deliveredAt ? (
          <>
            <CheckCircle2 className="size-3.5 text-success" />
            Delivered to Notion {relativeTime(report.deliveredAt)}
          </>
        ) : (
          <>
            <Clock3 className="size-3.5" />
            Notion delivery pending
          </>
        )}
      </p>
      {safeLink(report.reportUrl) && (
        <ExternalAnchor
          href={safeLink(report.reportUrl)}
          className={cn(buttonVariants({ variant: "outline" }), "w-full")}
        >
          <PlayCircle data-icon="inline-start" />
          Open full report
          <ExternalLink data-icon="inline-end" />
        </ExternalAnchor>
      )}
      <div className="flex flex-col gap-2">
        <SectionTitle>Verification checks</SectionTitle>
        <Accordion className="border">
          {report.checks.map((check) => (
            <AccordionItem key={check.name} value={check.name} className="px-3">
              <AccordionTrigger>
                <span className="flex items-center gap-2">
                  {check.status === "passed" ? (
                    <CheckCircle2 className="size-4 text-success" />
                  ) : (
                    <AlertTriangle className="size-4 text-warning" />
                  )}
                  {check.name}
                </span>
                <span className="ml-auto pr-2 font-normal text-muted-foreground">
                  {statusLabel(check.status)}
                </span>
              </AccordionTrigger>
              <AccordionContent>
                <dl className="grid gap-2 text-muted-foreground">
                  <dt className="font-medium text-foreground">Expected</dt>
                  <dd>{check.expected}</dd>
                  <dt className="font-medium text-foreground">Observed</dt>
                  <dd>{check.observed}</dd>
                  {check.evidence.length > 0 && (
                    <>
                      <dt className="font-medium text-foreground">Evidence</dt>
                      <dd>
                        <ul className="list-disc pl-4 font-mono text-[11px] break-all">
                          {check.evidence.map((path) => (
                            <li key={path}>{path}</li>
                          ))}
                        </ul>
                      </dd>
                    </>
                  )}
                </dl>
              </AccordionContent>
            </AccordionItem>
          ))}
        </Accordion>
      </div>
      <div className="flex flex-col gap-2">
        <SectionTitle>Tested revisions</SectionTitle>
        <ItemGroup className="border">
          {report.repositories.map((repo) => (
            <Item key={repo.repository} size="xs">
              <ItemContent>
                <ItemTitle>{repo.repository}</ItemTitle>
              </ItemContent>
              <ItemActions>
                <code className="bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                  {repo.commit?.slice(0, 10) ?? "Not recorded"}
                </code>
              </ItemActions>
            </Item>
          ))}
        </ItemGroup>
      </div>
      <p className="font-mono text-[11px] text-muted-foreground">
        Attempt {report.attemptId.slice(0, 8)} · {new Date(report.createdAt).toLocaleString()}
      </p>
    </section>
  );
}
