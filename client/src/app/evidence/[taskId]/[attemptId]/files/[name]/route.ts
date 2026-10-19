import { evidenceFile, fileError } from "@/server/evidence";

type RouteContext = { params: Promise<{ taskId: string; attemptId: string; name: string }> };

export async function GET(request: Request, context: RouteContext) {
  const { name, ...ids } = await context.params;

  return name === "report.json" || name === "report.md"
    ? await evidenceFile(request, ids, `files/${name}`)
    : fileError(404);
}
