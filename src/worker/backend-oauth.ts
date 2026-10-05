import { createHash, randomBytes } from "node:crypto";
import * as v from "valibot";

export interface OAuthAcquisitionReceipt {
  registrationHttpStatus?: number;
  authorizationHttpStatus?: number;
  tokenHttpStatus?: number;
}

export class OAuthFailure extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

function reject(code: string): never {
  throw new OAuthFailure(code);
}

/** Private cookie jar for a single pinned origin and one authorization exchange. */
class LocalCookies {
  private readonly cookies = new Map<string, { value: string; path: string; secure: boolean }>();

  receive(headers: Headers, url: URL): void {
    for (const raw of headers.getSetCookie()) {
      const [pair, ...attributes] = raw.split(";");
      const equals = pair.indexOf("=");
      const name = pair.slice(0, equals);
      const value = pair.slice(equals + 1);

      if (
        equals < 1 ||
        !/^[A-Za-z0-9_.-]{1,64}$/.test(name) ||
        !/^[\x21-\x7e]{0,2048}$/.test(value)
      ) {
        continue;
      }

      let path = url.pathname.slice(0, url.pathname.lastIndexOf("/")) || "/";
      let secure = false;
      let allowed = true;
      let expired = false;

      for (const attribute of attributes) {
        const [key, ...values] = attribute.trim().split("=");
        const setting = values.join("=");

        if (
          key.toLowerCase() === "domain" &&
          setting.replace(/^\./, "").toLowerCase() !== url.hostname
        ) {
          allowed = false;
        }

        if (key.toLowerCase() === "path") {
          path = setting;
        }

        if (key.toLowerCase() === "secure") {
          secure = true;
        }

        if (key.toLowerCase() === "max-age" && Number(setting) <= 0) {
          expired = true;
        }

        if (key.toLowerCase() === "expires" && Date.parse(setting) <= Date.now()) {
          expired = true;
        }
      }

      if (!allowed || (secure && url.protocol !== "https:") || !path.startsWith("/")) {
        continue;
      }

      if (expired) {
        this.cookies.delete(name);
      } else {
        if (this.cookies.size >= 32 && !this.cookies.has(name)) {
          reject("oauth_cookie_limit");
        }

        this.cookies.set(name, { value, path, secure });
      }
    }
  }

  header(url: URL): string {
    return [...this.cookies]
      .flatMap(([name, cookie]) =>
        (!cookie.secure || url.protocol === "https:") &&
        (url.pathname === cookie.path ||
          url.pathname.startsWith(cookie.path.endsWith("/") ? cookie.path : cookie.path + "/"))
          ? [`${name}=${cookie.value}`]
          : [],
      )
      .join("; ");
  }
}

/** Exercise the product's public client / authorization-code + S256 PKCE flow. */
export async function localMcpOAuth(
  base: URL,
  loginHeaders: Headers,
  signal: AbortSignal,
  receipt: OAuthAcquisitionReceipt,
  readText: (response: Response) => Promise<string>,
): Promise<string> {
  const cookies = new LocalCookies();
  cookies.receive(loginHeaders, new URL("auth/login/v2", base));

  if (!cookies.header(base)) {
    reject("oauth_login_session_unavailable");
  }

  const callback = new URL("factory-qa/oauth-return", base);

  const registration = await fetch(new URL("register", base), {
    method: "POST",
    redirect: "manual",
    signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Factory local QA",
      redirect_uris: [callback.href],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    }),
  });

  receipt.registrationHttpStatus = registration.status;

  if (!registration.ok) {
    await registration.body?.cancel();
    reject("oauth_registration_failed");
  }

  const client = v.parse(
    v.object({ client_id: v.pipe(v.string(), v.minLength(1), v.maxLength(2048)) }),
    JSON.parse(await readText(registration)),
  );

  const state = randomBytes(24).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const authorize = new URL("authorize", base);
  authorize.search = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: callback.href,
    response_type: "code",
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: new URL("mcp", base).href,
  }).toString();
  let current = authorize;
  let code: string | null = null;

  for (let count = 0; count < 5; count++) {
    // eslint-disable-next-line no-await-in-loop -- Follow only validated same-origin OAuth redirects, one at a time.
    const response = await fetch(current, {
      redirect: "manual",
      signal,
      headers: { Cookie: cookies.header(current) },
    });

    receipt.authorizationHttpStatus = response.status;
    cookies.receive(response.headers, current);
    const location = response.headers.get("location");
    // eslint-disable-next-line no-await-in-loop -- Release each redirect before opening the next response.
    await response.body?.cancel();

    if (response.status < 300 || response.status >= 400 || !location) {
      reject("oauth_authorization_failed");
    }

    const next = new URL(location, current);

    if (
      next.origin !== base.origin ||
      next.username ||
      next.password ||
      next.hash ||
      !next.pathname.startsWith(base.pathname)
    ) {
      reject("redirect_forbidden");
    }

    if (next.pathname === callback.pathname) {
      if (next.searchParams.get("state") !== state) {
        reject("oauth_state_mismatch");
      }

      code = next.searchParams.get("code");
      break;
    }

    if (next.pathname !== new URL("callback", base).pathname) {
      reject("redirect_forbidden");
    }

    current = next;
  }

  if (!code || code.length > 4096) {
    reject("oauth_authorization_failed");
  }

  const token = await fetch(new URL("token", base), {
    method: "POST",
    redirect: "manual",
    signal,
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.client_id,
      code,
      code_verifier: verifier,
      redirect_uri: callback.href,
    }),
  });

  receipt.tokenHttpStatus = token.status;

  if (!token.ok) {
    await token.body?.cancel();
    reject("oauth_token_failed");
  }

  const result = v.parse(
    v.object({
      access_token: v.pipe(
        v.string(),
        v.minLength(1),
        v.maxLength(16384),
        v.regex(/^[\x21-\x7e]+$/),
      ),
      token_type: v.pipe(
        v.string(),
        v.check((value) => value.toLowerCase() === "bearer"),
      ),
    }),
    JSON.parse(await readText(token)),
  );

  return result.access_token;
}
