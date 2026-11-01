import { evidenceFile, fileError } from "@/server/evidence";

type RouteContext = { params: Promise<{ taskId: string; attemptId: string; artifactId: string }> };

// Manifest artifact IDs are simple names; dot-only IDs would resolve as path segments upstream.
const ARTIFACT_ID = /^(?!\.+$)[A-Za-z0-9._-]{1,128}$/u;

// Or the artifact's manifest path, its / written as %2F (agents know paths, not IDs).
const ARTIFACT_PATH = /^(?!.*(?:^|\/)\.*(?:\/|$))[A-Za-z0-9._/-]{1,512}$/u;

export async function GET(request: Request, context: RouteContext) {
  const { artifactId, ...ids } = await context.params;
  const name = decoded(artifactId);

  return name !== null && (ARTIFACT_ID.test(name) || ARTIFACT_PATH.test(name))
    ? await evidenceFile(request, ids, `artifacts/${encodeURIComponent(name)}`)
    : fileError(404);
}

function decoded(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}
