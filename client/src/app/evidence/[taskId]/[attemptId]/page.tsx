import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { EvidencePage, EvidenceUnavailable } from "@/features/evidence/evidence-page";
import { statusLabel } from "@/features/factory/format";
import { loadEvidence } from "@/server/evidence";

export const dynamic = "force-dynamic";

type PageProps = { params: Promise<{ taskId: string; attemptId: string }> };

export async function generateMetadata(props: PageProps): Promise<Metadata> {
  const { taskId, attemptId } = await props.params,
    evidence = await loadEvidence(taskId, attemptId);

  return {
    title:
      evidence && evidence !== "unavailable"
        ? `QA ${statusLabel(evidence.outcome).toLowerCase()} · ${evidence.task.title}`
        : "QA evidence · Factory",
    robots: { index: false, follow: false },
    referrer: "no-referrer",
  };
}

export default async function EvidenceRoute(props: PageProps) {
  const { taskId, attemptId } = await props.params,
    evidence = await loadEvidence(taskId, attemptId);

  if (evidence === null) {
    notFound();
  }

  return evidence === "unavailable" ? (
    <EvidenceUnavailable />
  ) : (
    <EvidencePage evidence={evidence} base={`/evidence/${taskId}/${attemptId}`} />
  );
}
