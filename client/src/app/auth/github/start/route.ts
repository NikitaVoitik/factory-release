import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { appOrigin, cookieOptions, operatorSession, SESSION_COOKIE } from "@/server/auth";
import { createGitHubFlow, GITHUB_FLOW_COOKIE, loadGitHubConnection } from "@/server/github";

export async function POST(request: NextRequest) {
  const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

  if (request.headers.get("origin") !== appOrigin()) {
    return NextResponse.json({ error: "origin_not_allowed" }, { status: 403, headers });
  }

  const session = (await cookies()).get(SESSION_COOKIE)?.value;

  if (!session || !(await operatorSession())) {
    return NextResponse.json({ error: "sign_in_required" }, { status: 401, headers });
  }

  const connection = await loadGitHubConnection();

  if (!("installUrl" in connection)) {
    return NextResponse.json({ error: "github_unavailable" }, { status: 503, headers });
  }

  const flow = await createGitHubFlow(session);
  const target = new URL(connection.installUrl);
  target.searchParams.set("state", flow.state);
  const response = NextResponse.redirect(target, { status: 303, headers });
  response.cookies.set(GITHUB_FLOW_COOKIE, flow.token, { ...cookieOptions(), maxAge: 600 });

  return response;
}
