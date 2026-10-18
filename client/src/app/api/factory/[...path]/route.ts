import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import * as v from "valibot";
import { operatorSession, appOrigin } from "@/server/auth";
import {
  CONTROL_ACTION_SCHEMA,
  CONTROL_SNAPSHOT_SCHEMA,
  CONTROL_DETAIL_SCHEMA,
} from "@/lib/contracts";

type RouteContext = { params: Promise<{ path: string[] }> };

export async function GET(request: NextRequest, context: RouteContext) {
  return await proxy(request, context);
}

export async function POST(request: NextRequest, context: RouteContext) {
  return await proxy(request, context);
}

async function proxy(request: NextRequest, context: RouteContext) {
  if (request.method === "POST" && request.headers.get("origin") !== appOrigin()) {
    return NextResponse.json({ error: "origin_not_allowed" }, { status: 403 });
  }

  const session = await operatorSession();

  if (!session) {
    return NextResponse.json({ error: "sign_in_required" }, { status: 401 });
  }

  const path = (await context.params).path.join("/");

  if (
    !(
      request.method === "GET" &&
      (path === "snapshot" || /^tasks\/[A-Za-z0-9_-]{1,128}$/u.test(path))
    ) &&
    !(request.method === "POST" && path === "actions")
  ) {
    return NextResponse.json({ error: "route_not_found" }, { status: 404 });
  }

  let body: string | undefined;

  if (request.method === "POST") {
    if (
      !request.headers.get("content-type")?.startsWith("application/json") ||
      Number(request.headers.get("content-length")) > 16_384
    ) {
      return NextResponse.json({ error: "invalid_action" }, { status: 400 });
    }

    const raw = await request.text();

    if (Buffer.byteLength(raw) > 16_384) {
      return NextResponse.json({ error: "request_too_large" }, { status: 413 });
    }

    const parsed = v.safeParse(v.pipe(v.string(), v.parseJson(), CONTROL_ACTION_SCHEMA), raw);

    if (!parsed.success) {
      return NextResponse.json({ error: "invalid_action" }, { status: 400 });
    }

    body = JSON.stringify(parsed.output);
  }

  try {
    const origin = process.env.FACTORY_API_ORIGIN,
      token = process.env.FACTORY_CONTROL_PLANE_TOKEN;

    if (!origin || !token) {
      return NextResponse.json({ error: "factory_not_configured" }, { status: 503 });
    }

    const url = new URL(origin);

    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/" ||
      (url.protocol !== "https:" &&
        !(url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname)))
    ) {
      throw new Error("Invalid Factory API origin");
    }

    const upstream = await fetch(new URL("/control-plane/v1/" + path, url), {
      method: request.method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-factory-actor": session.email,
      },
      body,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });

    if (!upstream.ok) {
      return NextResponse.json(
        {
          error:
            upstream.status === 409
              ? "task_changed"
              : upstream.status === 404
                ? "task_not_found"
                : "factory_request_failed",
        },
        { status: upstream.status === 409 ? 409 : upstream.status === 404 ? 404 : 503 },
      );
    }

    const raw = await upstream.text();

    if (Buffer.byteLength(raw) > 2_097_152) {
      throw new Error("Factory response exceeded limit");
    }

    const json = v.parse(v.pipe(v.string(), v.parseJson()), raw);

    const payload =
      path === "snapshot"
        ? v.parse(CONTROL_SNAPSHOT_SCHEMA, json)
        : path.startsWith("tasks/")
          ? v.parse(CONTROL_DETAIL_SCHEMA, json)
          : v.parse(v.object({ ok: v.boolean() }), json);

    return NextResponse.json(payload, { headers: { "cache-control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "factory_unreachable" }, { status: 503 });
  }
}
