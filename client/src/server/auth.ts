import "server-only";
import { cookies } from "next/headers";
import { SignJWT, jwtVerify, createRemoteJWKSet } from "jose";
import * as v from "valibot";
import { isOperatorEmail, operatorEmailDomain } from "./organization";

export const SESSION_COOKIE = "factory-session";

export const FLOW_COOKIE = "factory-login";

const issuer = "product-factory-ui";

const sessionSchema = v.object({
  sub: v.string(),
  email: v.pipe(v.string(), v.email(), v.check(isOperatorEmail)),
  name: v.string(),
  emailVerified: v.literal(true),
});

export type OperatorSession = v.InferOutput<typeof sessionSchema>;

const googleKeys = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));

export function appOrigin() {
  const url = new URL(process.env.FACTORY_UI_URL ?? "http://127.0.0.1:3100");

  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname))
  ) {
    throw new Error("Factory UI requires an HTTPS origin");
  }

  return url.origin;
}

export function sessionKey() {
  const secret = process.env.FACTORY_UI_SESSION_SECRET;

  if (!secret || secret.length < 32) {
    throw new Error("Factory UI session secret is not configured");
  }

  return new TextEncoder().encode(secret);
}

export function cookieOptions() {
  return {
    httpOnly: true,
    secure: appOrigin().startsWith("https:"),
    sameSite: "lax" as const,
    path: "/",
  };
}

export function authConfigured() {
  return Boolean(
    process.env.FACTORY_UI_GOOGLE_CLIENT_ID &&
    process.env.FACTORY_UI_GOOGLE_CLIENT_SECRET &&
    process.env.FACTORY_UI_SESSION_SECRET &&
    process.env.FACTORY_UI_URL,
  );
}

export async function operatorSession(): Promise<OperatorSession | null> {
  try {
    const token = (await cookies()).get(SESSION_COOKIE)?.value;

    if (!token) {
      return null;
    }

    const result = await jwtVerify(token, sessionKey(), {
      issuer,
      audience: issuer,
      algorithms: ["HS256"],
    });

    return v.parse(sessionSchema, result.payload);
  } catch {
    return null;
  }
}

export async function sessionToken(email: string, name: string, subject: string) {
  return await new SignJWT({ email, name, emailVerified: true })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(issuer)
    .setAudience(issuer)
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime("8h")
    .sign(sessionKey());
}

export async function loginToken(state: string, nonce: string, verifier: string) {
  return await new SignJWT({ state, nonce, verifier })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(issuer)
    .setAudience("factory-google-login")
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(sessionKey());
}

export async function loginFlow(token: string) {
  const result = await jwtVerify(token, sessionKey(), {
    issuer,
    audience: "factory-google-login",
    algorithms: ["HS256"],
  });

  return v.parse(
    v.object({ state: v.string(), nonce: v.string(), verifier: v.string() }),
    result.payload,
  );
}

export async function verifyGoogleIdentity(token: string, nonce: string) {
  const result = await jwtVerify(token, googleKeys, {
    issuer: ["https://accounts.google.com", "accounts.google.com"],
    audience: process.env.FACTORY_UI_GOOGLE_CLIENT_ID,
    algorithms: ["RS256"],
  });

  const identity = v.parse(
    v.object({
      sub: v.string(),
      email: v.pipe(v.string(), v.email(), v.check(isOperatorEmail)),
      email_verified: v.union([v.literal(true), v.literal("true")]),
      hd: v.literal(operatorEmailDomain()),
      nonce: v.literal(nonce),
      name: v.optional(v.string(), "Factory operator"),
    }),
    result.payload,
  );

  return { email: identity.email, name: identity.name, subject: identity.sub };
}
