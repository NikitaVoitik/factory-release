import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { appOrigin, cookieOptions, operatorSession, SESSION_COOKIE } from "@/server/auth";
import { GITHUB_FLOW_COOKIE, loadGitHubConnection, verifyGitHubFlow } from "@/server/github";

export async function GET(request: NextRequest) {
  let target = "/connections?github=failed";

  try {
    const state = request.nextUrl.searchParams.get("state");
    const installationId = request.nextUrl.searchParams.get("installation_id");
    const flow = request.cookies.get(GITHUB_FLOW_COOKIE)?.value;
    const session = (await cookies()).get(SESSION_COOKIE)?.value;

    if (!state || !flow || !session || !(await operatorSession())) {
      throw new Error("GitHub installation flow missing");
    }

    await verifyGitHubFlow(flow, state, session);
    const connection = await loadGitHubConnection();

    if (connection.status !== "connected" || String(connection.installationId) !== installationId) {
      throw new Error("GitHub installation could not be verified");
    }

    target = "/connections";
  } catch {
    // Only a generic error is exposed; the installation ID in the callback is never trusted.
  }

  const response = NextResponse.redirect(new URL(target, appOrigin()), {
    status: 303,
    headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" },
  });

  response.cookies.set(GITHUB_FLOW_COOKIE, "", { ...cookieOptions(), maxAge: 0 });

  return response;
}
