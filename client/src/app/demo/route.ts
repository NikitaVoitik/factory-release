import { NextResponse } from "next/server";
import { appOrigin, cookieOptions, sessionToken, SESSION_COOKIE } from "@/server/auth";
import { operatorEmailDomain } from "@/server/organization";

export async function GET() {
  const origin = new URL(appOrigin()),
    backend = new URL(process.env.FACTORY_API_ORIGIN ?? "https://unconfigured.invalid");

  if (
    process.env.FACTORY_UI_DEMO !== "1" ||
    !["127.0.0.1", "localhost"].includes(origin.hostname) ||
    !["127.0.0.1", "localhost"].includes(backend.hostname)
  ) {
    return NextResponse.json({ error: "demo_unavailable" }, { status: 404 });
  }

  const response = NextResponse.redirect(origin);
  response.cookies.set(
    SESSION_COOKIE,
    await sessionToken(`preview@${operatorEmailDomain()}`, "Preview operator", "local-preview"),
    { ...cookieOptions(), maxAge: 3600 },
  );

  return response;
}
