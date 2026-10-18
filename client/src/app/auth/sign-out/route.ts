import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { appOrigin, cookieOptions, SESSION_COOKIE } from "@/server/auth";

export function POST(request: NextRequest) {
  if (request.headers.get("origin") !== appOrigin()) {
    return NextResponse.json({ error: "origin_not_allowed" }, { status: 403 });
  }

  const response = NextResponse.redirect(new URL("/login", appOrigin()), 303);
  response.cookies.set(SESSION_COOKIE, "", { ...cookieOptions(), maxAge: 0 });

  return response;
}
