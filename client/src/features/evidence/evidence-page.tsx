import Link from "next/link";
import {
  AlertTriangle,
  CheckCircle2,
  CloudOff,
  Download,
  ExternalLink,
  FileCheck2,
  FileX2,
  GitPullRequest,
  Workflow,
} from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { badgeVariants } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Item, ItemActions, ItemContent, ItemGroup, ItemTitle } from "@/components/ui/item";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { ExternalAnchor } from "@/components/external-anchor";
import { InlineEmpty, SectionCard } from "@/components/section-card";
import { StatusBadge } from "@/components/status-badge";
import { safeLink } from "@/features/factory/format";
import { FactList, SectionTitle } from "@/features/task-detail/detail-parts";
import type { ControlEvidence } from "@/lib/contracts";
import { cn } from "@/lib/utils";
import { ScreenshotGallery } from "./screenshot-gallery";

type Artifact = NonNullable<ControlEvidence["files"]>["artifacts"][number];

const warningAlert = "border-warning/30 bg-warning/10 text-warning";

// Rendered on the server for every reader, so fix the zone rather than guess theirs.
const when = (value: string) =>
  new Date(value).toLocaleString("en", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  }) + " UTC";

const size = (bytes: number) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1_048_576
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / 1_048_576).toFixed(1)} MB`;

function EvidenceShell(props: { label?: string; children: React.ReactNode }) {
  return (
    <div className="min-h-svh bg-background">
      <header className="sticky top-0 z-10 border-b bg-background/90 backdrop-blur">
        <div className="mx-auto flex h-12 max-w-5xl items-center gap-3 px-4 md:px-6">
          <Link
            href="/"
            className="flex items-center gap-2 font-heading text-sm font-bold tracking-wider uppercase"
          >
            <span className="flex size-6 items-center justify-center bg-primary text-primary-foreground">
              <Workflow className="size-3.5" />
            </span>
            Factory
          </Link>
          <span aria-hidden="true" className="text-muted-foreground">
            /
          </span>
          <span className="text-xs text-muted-foreground">QA evidence</span>
          {props.label && (
            <span className="ml-auto font-mono text-[11px] text-muted-foreground">
              {props.label}
            </span>
          )}
        </div>
      </header>
      <main className="mx-auto flex w-full max-w-5xl flex-col gap-6 p-4 md:p-6">
        {props.children}
      </main>
    </div>
  );
}

export function EvidenceUnavailable() {
  return (
    <EvidenceShell>
      <InlineEmpty
        icon={CloudOff}
        title="Evidence is temporarily unavailable"
        description="Factory could not load this QA report right now. Try again in a few minutes."
      />
    </EvidenceShell>
  );
}

/** The public, read-only report for one accepted QA attempt. */
export function EvidencePage(props: { evidence: ControlEvidence; base: string }) {
  const evidence = props.evidence,
    artifacts = evidence.files?.artifacts ?? [],
    byPath = new Map(artifacts.map((artifact) => [artifact.path, artifact])),
    href = (artifact: Artifact) => `${props.base}/artifacts/${encodeURIComponent(artifact.id)}`;

  // A pass can still record checks it could not finish; say so rather than hide them.
  const limitations =
    evidence.outcome === "passed"
      ? evidence.checks.filter((check) => check.status === "blocked" && check.completedAt)
      : [];

  const counts = (["passed", "failed", "blocked"] as const)
    .map(
      (status) => `${evidence.checks.filter((check) => check.status === status).length} ${status}`,
    )
    .join(" · ");

  const screenshots = artifacts.filter((artifact) => artifact.media === "image"),
    videos = artifacts.filter((artifact) => artifact.media === "video");

  return (
    <EvidenceShell label={evidence.task.externalId ?? undefined}>
      <div className="flex flex-col gap-2">
        <p className="font-mono text-[11px] tracking-wider text-muted-foreground uppercase">
          Attempt {evidence.attemptId.slice(0, 8)} · Accepted {when(evidence.acceptedAt)}
        </p>
        <h1 className="text-xl leading-snug font-semibold sm:text-2xl">{evidence.task.title}</h1>
      </div>

      <Card
        className={cn(
          "border-l-4",
          evidence.outcome === "passed" && limitations.length === 0
            ? "border-l-success"
            : "border-l-warning",
        )}
      >
        <CardHeader className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-col gap-1">
            <h2 className="font-heading text-sm font-bold tracking-wider uppercase">
              {limitations.length > 0 ? "QA passed with limitations" : `QA ${evidence.outcome}`}
            </h2>
            <p className="font-mono text-[11px] text-muted-foreground">{counts}</p>
          </div>
          <StatusBadge status={evidence.outcome} />
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <p className="leading-relaxed">{evidence.summary}</p>
          {evidence.blockingReason && (
            <Alert className={warningAlert}>
              <AlertTriangle />
              <AlertTitle>Blocking reason</AlertTitle>
              <AlertDescription className="text-current/80">
                {evidence.blockingReason}
              </AlertDescription>
            </Alert>
          )}
          {limitations.length > 0 && (
            <Alert className={warningAlert}>
              <AlertTriangle />
              <AlertTitle>What remains unverified</AlertTitle>
              <AlertDescription className="text-current/80">
                <ul className="list-disc pl-4">
                  {limitations.map((check) => (
                    <li key={check.name}>
                      {check.name} — {check.observed}
                    </li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}
          <PackageStatus evidence={evidence} />
          {evidence.files && (
            <div className="flex flex-wrap gap-2">
              <a
                href={`${props.base}/files/report.md`}
                className={buttonVariants({ variant: "outline", size: "sm" })}
              >
                <Download data-icon="inline-start" />
                Markdown report
              </a>
              <a
                href={`${props.base}/files/report.json`}
                className={buttonVariants({ variant: "outline", size: "sm" })}
              >
                <Download data-icon="inline-start" />
                JSON report
              </a>
            </div>
          )}
        </CardContent>
      </Card>

      <SectionCard title="Checks" count={evidence.checks.length}>
        {evidence.checks.length === 0 ? (
          <InlineEmpty icon={FileX2} title="No checks were completed" />
        ) : (
          <ol className="divide-y">
            {evidence.checks.map((check, index) => (
              <li key={check.name} className="flex flex-col gap-3 p-4">
                <div className="flex items-start justify-between gap-3">
                  <h3 className="text-sm font-semibold">
                    {index + 1}. {check.name}
                  </h3>
                  <StatusBadge status={check.status} />
                </div>
                <dl className="grid gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1">
                    <dt>
                      <SectionTitle>Expected</SectionTitle>
                    </dt>
                    <dd className="leading-relaxed whitespace-pre-wrap">{check.expected}</dd>
                  </div>
                  <div className="flex flex-col gap-1">
                    <dt>
                      <SectionTitle>Observed</SectionTitle>
                    </dt>
                    <dd className="leading-relaxed whitespace-pre-wrap">{check.observed}</dd>
                  </div>
                </dl>
                {check.evidence.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {check.evidence.map((path) => {
                      const artifact = byPath.get(path);

                      return artifact ? (
                        <a
                          key={path}
                          href={`#artifact-${artifact.id}`}
                          className={cn(badgeVariants({ variant: "outline" }), "font-mono")}
                        >
                          {path}
                        </a>
                      ) : (
                        <span
                          key={path}
                          className={cn(badgeVariants({ variant: "outline" }), "font-mono")}
                        >
                          {path}
                        </span>
                      );
                    })}
                  </div>
                )}
                <p className="font-mono text-[11px] text-muted-foreground">
                  {when(check.startedAt)} →{" "}
                  {check.completedAt ? when(check.completedAt) : "Not completed"}
                </p>
              </li>
            ))}
          </ol>
        )}
      </SectionCard>

      {evidence.files && (
        <>
          <SectionCard title="Screenshots" count={screenshots.length}>
            {screenshots.length === 0 ? (
              <InlineEmpty icon={FileX2} title="No screenshots were captured" />
            ) : (
              <ScreenshotGallery
                screenshots={screenshots.map((artifact) => ({
                  id: artifact.id,
                  path: artifact.path,
                  src: href(artifact),
                  size: size(artifact.bytes),
                }))}
              />
            )}
          </SectionCard>

          <SectionCard title="Videos" count={videos.length}>
            {videos.length === 0 ? (
              <InlineEmpty icon={FileX2} title="No video was captured" />
            ) : (
              <div className="flex flex-col gap-4 p-4">
                {videos.map((artifact) => (
                  <figure
                    key={artifact.id}
                    id={`artifact-${artifact.id}`}
                    className="flex flex-col gap-2"
                  >
                    {/* QA recordings have no audio track or captions to offer. */}
                    {/* oxlint-disable-next-line jsx-a11y/media-has-caption */}
                    <video
                      controls
                      preload="metadata"
                      aria-label={artifact.path}
                      src={href(artifact)}
                      className="max-h-[480px] w-full border bg-black"
                    />
                    <figcaption className="font-mono text-[11px] break-all text-muted-foreground">
                      {artifact.path} · {size(artifact.bytes)}
                    </figcaption>
                  </figure>
                ))}
              </div>
            )}
          </SectionCard>

          <SectionCard title="All artifacts" count={artifacts.length}>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">File</TableHead>
                  <TableHead>Kind</TableHead>
                  <TableHead className="pr-4 text-right">Size</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {artifacts.map((artifact) => (
                  <TableRow
                    key={artifact.id}
                    id={artifact.media ? undefined : `artifact-${artifact.id}`}
                  >
                    <TableCell className="pl-4 font-mono text-[11px] whitespace-normal">
                      <a
                        href={href(artifact)}
                        className="break-all underline-offset-4 hover:underline"
                      >
                        {artifact.path}
                      </a>
                    </TableCell>
                    <TableCell className="text-muted-foreground">{artifact.kind}</TableCell>
                    <TableCell className="pr-4 text-right font-mono text-[11px] text-muted-foreground">
                      {size(artifact.bytes)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </SectionCard>
        </>
      )}

      <SectionCard title="Attempt" contentClassName="flex flex-col gap-5 p-4">
        <FactList
          facts={[
            ["Factory task", evidence.task.externalId ?? evidence.task.id],
            ["QA attempt", evidence.attemptId],
            ["Accepted", when(evidence.acceptedAt)],
            [
              "Evidence generated",
              evidence.files ? when(evidence.files.generatedAt) : "Not uploaded",
            ],
          ]}
        />
        {evidence.repositories.length > 0 && (
          <div className="flex flex-col gap-2">
            <SectionTitle>Tested revisions</SectionTitle>
            <ItemGroup className="border">
              {evidence.repositories.map((repo) => (
                <Item key={repo.repository} size="xs">
                  <ItemContent>
                    <ItemTitle>{repo.repository}</ItemTitle>
                  </ItemContent>
                  <ItemActions>
                    <code className="bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                      {repo.commit.slice(0, 10)}
                    </code>
                    {safeLink(repo.pullRequestUrl) && (
                      <ExternalAnchor
                        href={safeLink(repo.pullRequestUrl)}
                        className={buttonVariants({ variant: "ghost", size: "xs" })}
                      >
                        <GitPullRequest data-icon="inline-start" />
                        Pull request
                        <ExternalLink data-icon="inline-end" />
                      </ExternalAnchor>
                    )}
                  </ItemActions>
                </Item>
              ))}
            </ItemGroup>
          </div>
        )}
      </SectionCard>
    </EvidenceShell>
  );
}

function PackageStatus(props: { evidence: ControlEvidence }) {
  const { files, packageStatus, warnings } = props.evidence;

  const [title, Icon, tone] = !files
    ? ([
        "Evidence files were not uploaded",
        FileX2,
        "border-border bg-muted text-muted-foreground",
      ] as const)
    : packageStatus === "complete"
      ? ([
          "All evidence verified",
          CheckCircle2,
          "border-success/30 bg-success/10 text-success",
        ] as const)
      : (["Evidence package is incomplete", FileCheck2, warningAlert] as const);

  return (
    <Alert className={tone}>
      <Icon />
      <AlertTitle>{title}</AlertTitle>
      {warnings.length > 0 && (
        <AlertDescription className="text-current/80">
          <ul className="list-disc pl-4">
            {warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        </AlertDescription>
      )}
    </Alert>
  );
}
