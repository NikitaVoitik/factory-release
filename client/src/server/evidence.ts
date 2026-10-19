import "server-only";
import { cache } from "react";
import * as v from "valibot";
import { CONTROL_EVIDENCE_SCHEMA, type ControlEvidence } from "@/lib/contracts";
import { callFactory } from "./factory-api";

const ID = /^[A-Za-z0-9_-]{1,128}$/u;

// Evidence is public: anyone with the link may read it, so responses must never become an
// active document on the Factory origin, be indexed, or leak the page URL onwards.
const FILE_HEADERS = {
  "x-content-type-options": "nosniff",
  "content-security-policy":
    "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'",
  "cross-origin-resource-policy": "same-origin",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
};

const PASSED_HEADERS = [
  "content-type",
  "content-disposition",
  "content-length",
  "content-range",
  "accept-ranges",
];

/** One accepted QA attempt for its public page: null when absent, "unavailable" on failure. */
export const loadEvidence = cache(
  async (taskId: string, attemptId: string): Promise<ControlEvidence | null | "unavailable"> => {
    if (!ID.test(taskId) || !ID.test(attemptId)) {
      return null;
    }

    try {
      const upstream = await callFactory(`evidence/${taskId}/${attemptId}`);

      if (upstream?.status === 404) {
        return null;
      }

      if (!upstream?.ok) {
        return "unavailable";
      }

      const raw = await upstream.text();

      if (Buffer.byteLength(raw) > 4_194_304) {
        return "unavailable";
      }

      return v.parse(v.pipe(v.string(), v.parseJson(), CONTROL_EVIDENCE_SCHEMA), raw);
    } catch {
      return "unavailable";
    }
  },
);

/** Stream `files/report.json`, `files/report.md` or `artifacts/<id>` of an accepted attempt. */
export async function evidenceFile(
  request: Request,
  ids: { taskId: string; attemptId: string },
  file: string,
): Promise<Response> {
  if (!ID.test(ids.taskId) || !ID.test(ids.attemptId)) {
    return fileError(404);
  }

  const range = request.headers.get("range");
  let upstream: Response | null;

  try {
    upstream = await callFactory(`evidence/${ids.taskId}/${ids.attemptId}/${file}`, {
      headers: range ? { range } : {},
      // Videos stream for as long as a reader watches; the default request timeout is for JSON.
      timeout: 600_000,
    });
  } catch {
    return fileError(503);
  }

  if (upstream?.status === 404) {
    return fileError(404);
  }

  if (!upstream || !(upstream.ok || upstream.status === 416)) {
    return fileError(503);
  }

  const headers = new Headers({ ...FILE_HEADERS, "cache-control": "private, max-age=3600" });

  for (const name of PASSED_HEADERS) {
    const value = upstream.headers.get(name);

    if (value) {
      headers.set(name, value);
    }
  }

  return new Response(upstream.body, { status: upstream.status, headers });
}

export function fileError(status: 404 | 503) {
  return new Response(status === 404 ? "Not found" : "Evidence is temporarily unavailable", {
    status,
    headers: { ...FILE_HEADERS, "content-type": "text/plain; charset=utf-8" },
  });
}
