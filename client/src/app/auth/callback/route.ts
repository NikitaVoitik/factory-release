import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import * as v from "valibot";
import {
  appOrigin,
  cookieOptions,
  FLOW_COOKIE,
  SESSION_COOKIE,
  loginFlow,
  sessionToken,
  verifyGoogleIdentity,
} from "@/server/auth";

export async function GET(request: NextRequest) {
  let response: NextResponse;

  try {
    const code = request.nextUrl.searchParams.get("code"),
      state = request.nextUrl.searchParams.get("state"),
      cookie = request.cookies.get(FLOW_COOKIE)?.value;

    if (!code || !state || !cookie) {
      throw new Error("Login state is missing");
    }

    const flow = await loginFlow(cookie);

    if (state !== flow.state) {
      throw new Error("Login state does not match");
    }

    const exchange = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: process.env.FACTORY_UI_GOOGLE_CLIENT_ID ?? "",
        client_secret: process.env.FACTORY_UI_GOOGLE_CLIENT_SECRET ?? "",
        redirect_uri: appOrigin() + "/auth/callback",
        grant_type: "authorization_code",
        code_verifier: flow.verifier,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!exchange.ok) {
      throw new Error("Google sign-in was rejected");
    }

    const tokens = v.parse(
      v.pipe(v.string(), v.parseJson(), v.object({ id_token: v.string() })),
      await exchange.text(),
    );

    const identity = await verifyGoogleIdentity(tokens.id_token, flow.nonce);
    response = NextResponse.redirect(new URL("/", appOrigin()));
    response.cookies.set(
      SESSION_COOKIE,
      await sessionToken(identity.email, identity.name, identity.subject),
      { ...cookieOptions(), maxAge: 28_800 },
    );
  } catch {
    response = NextResponse.redirect(new URL("/login?error=access", appOrigin()));
  }

  response.cookies.set(FLOW_COOKIE, "", { ...cookieOptions(), maxAge: 0 });

  return response;
}
