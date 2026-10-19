import type { BrowserContext } from "@playwright/test";
import { SignJWT } from "jose";

export const secret = "isolated-ui-session-secret-1234567890abcdef";

/** Add an independently signed synthetic operator session; Google is never contacted. */
export async function signIn(context: BrowserContext) {
  const token = await new SignJWT({
    email: "operator@example.com",
    name: "Nikita",
    emailVerified: true,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer("product-factory-ui")
    .setAudience("product-factory-ui")
    .setSubject("synthetic-operator")
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(secret));

  await context.addCookies([
    {
      name: "factory-session",
      value: token,
      url: "http://127.0.0.1:3100",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
}
