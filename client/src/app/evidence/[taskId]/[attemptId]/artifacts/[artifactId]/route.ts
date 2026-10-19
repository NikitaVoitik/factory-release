import { evidenceFile, fileError } from "@/server/evidence";

type RouteContext = { params: Promise<{ taskId: string; attemptId: string; artifactId: string }> };

// Manifest artifact IDs are simple names; dot-only IDs would resolve as path segments upstream.
const ARTIFACT_ID = /^(?!\.+$)[A-Za-z0-9._-]{1,128}$/u;

export async function GET(request: Request, context: RouteContext) {
  const { artifactId, ...ids } = await context.params;

  return ARTIFACT_ID.test(artifactId)
    ? await evidenceFile(request, ids, `artifacts/${artifactId}`)
    : fileError(404);
}
