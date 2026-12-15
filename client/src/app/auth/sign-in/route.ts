import { randomBytes, createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { appOrigin, authConfigured, cookieOptions, FLOW_COOKIE, loginToken } from "@/server/auth";
import { operatorEmailDomain } from "@/server/organization";

export async function GET() {
  if (!authConfigured()) {
    return NextResponse.redirect(new URL("/login?error=configuration", appOrigin()));
  }

  const state = randomBytes(32).toString("base64url"),
    nonce = randomBytes(32).toString("base64url"),
    verifier = randomBytes(48).toString("base64url");

  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: process.env.FACTORY_UI_GOOGLE_CLIENT_ID ?? "",
    redirect_uri: appOrigin() + "/auth/callback",
    response_type: "code",
    scope: "openid email profile",
    state,
    nonce,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    hd: operatorEmailDomain(),
    prompt: "select_account",
  }).toString();
  const response = NextResponse.redirect(url);
  response.cookies.set(FLOW_COOKIE, await loginToken(state, nonce, verifier), {
    ...cookieOptions(),
    maxAge: 600,
  });

  return response;
}
