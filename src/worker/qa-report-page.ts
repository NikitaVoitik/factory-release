import { createHash } from "node:crypto";
import type { QaArtifact, QaArtifactManifest, QaPackagedReport } from "./qa-artifacts.ts";

const escape = (value: string): string =>
  value.replace(/[&<>"']/gu, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });

// Encode each segment, not the whole path: ?/# and even scheme-like filenames
// must remain literal S3 keys, never a query, fragment or executable URL.
const artifactUrl = (path: string): string => path.split("/").map(encodeURIComponent).join("/");

const STYLE = `
:root { color-scheme: light dark; font: 16px/1.6 system-ui, sans-serif; }
* { box-sizing: border-box; }
body { margin: 0; background: light-dark(#f5f6f8, #15171b); color: light-dark(#20242b, #eceef2); }
main { max-width: 1060px; margin: auto; padding: 32px 20px 64px; }
h1 { font-size: clamp(1.7rem, 4vw, 2.6rem); line-height: 1.2; }
h1, h2, h3, summary { overflow-wrap: anywhere; }
h2, h3 { line-height: 1.3; }
a { color: light-dark(#2454bc, #91b7ff); overflow-wrap: anywhere; }
p, dd, li, code { overflow-wrap: anywhere; white-space: pre-wrap; }
nav { display: flex; flex-wrap: wrap; gap: 12px 24px; margin: 20px 0; }
section, article, figure { border: 1px solid light-dark(#dce0e6, #363b45); border-radius: 12px; padding: 20px; margin: 20px 0; background: light-dark(#fff, #20242b); }
article { box-shadow: none; }
figure { margin: 0; padding: 12px; }
dt { font-weight: 650; } dd { margin: 4px 0 16px; }
.eyebrow, .meta { color: light-dark(#606977, #b7beca); font-size: .9rem; overflow-wrap: anywhere; }
.result { border-left: 6px solid light-dark(#737d8d, #a6b0c0); }
.passed { border-left-color: light-dark(#22834a, #66c68e); }
.failed { border-left-color: light-dark(#b33434, #ef9292); }
.blocked { border-left-color: light-dark(#996513, #e6bd72); }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 290px), 1fr)); gap: 16px; }
.grid > * { min-width: 0; }
img, video { display: block; width: 100%; height: auto; max-height: 640px; object-fit: contain; border-radius: 6px; background: #111; }
figcaption { margin-top: 10px; }
details { margin: 12px 0; }
summary { cursor: pointer; font-weight: 650; }
ul { padding-left: 24px; }
.inventory li { margin: 8px 0; }
`;

/**
 * A script-free, self-contained view of finalized evidence. All report text is
 * untrusted literal text; only manifest-relative media is embedded. This is a
 * presentation, not a new verdict or an active snapshot of the tested product.
 */
export function renderQaReportHtml(
  report: QaPackagedReport,
  manifest: Pick<QaArtifactManifest, "artifacts">,
): string {
  const artifacts = new Map(manifest.artifacts.map((artifact) => [artifact.id, artifact]));

  const outcome =
    report.verdict.outcome === "passed" && report.evidence.status === "incomplete"
      ? "blocked"
      : report.verdict.outcome;

  const limitations =
    outcome === "passed" && report.evidence.status === "complete"
      ? report.checks.filter((check) => check.status === "blocked" && check.completedAt !== null)
      : [];

  const label = limitations.length > 0 ? "Passed with limitations" : outcome;

  const unverified =
    limitations.length > 0
      ? `<section class="result blocked" aria-labelledby="unverified"><h2 id="unverified">What remains unverified</h2><ul>${limitations.map((check) => `<li>${escape(check.name)} — ${escape(check.observed)}</li>`).join("")}</ul></section>`
      : "";

  const counts = (["passed", "failed", "blocked"] as const)
    .map((status) => `${report.checks.filter((check) => check.status === status).length} ${status}`)
    .join(" · ");

  const artifactLink = (artifact: QaArtifact): string =>
    `<a href="${escape(artifactUrl(artifact.path))}">${escape(artifact.kind)} — ${escape(artifact.id)}</a>`;

  const checks = report.checks
    .map((check, index) => {
      const evidence = check.evidenceIds
        .flatMap((id) => {
          const artifact = artifacts.get(id);

          return artifact
            ? [
                `<li><a href="#artifact-${escape(artifact.id)}">${escape(artifact.kind)} — ${escape(artifact.id)}</a></li>`,
              ]
            : [];
        })
        .join("");

      return `<article class="${check.status}">
<h3>${index + 1}. ${escape(check.name)} — ${check.status}</h3>
<dl><dt>Expected</dt><dd>${escape(check.expected)}</dd><dt>Observed</dt><dd>${escape(check.observed)}</dd></dl>
<p class="meta">${escape(check.startedAt)} → ${escape(check.completedAt ?? "Not completed")}</p>
<details><summary>Evidence (${check.evidenceIds.length})</summary>${evidence ? `<ul>${evidence}</ul>` : "<p>No evidence was associated with this check.</p>"}</details>
</article>`;
    })
    .join("\n");

  const screenshots = manifest.artifacts.filter((artifact) => artifact.kind === "screenshot");
  const videos = manifest.artifacts.filter((artifact) => artifact.kind === "video");

  const media = (artifact: QaArtifact): string => {
    const url = escape(artifactUrl(artifact.path));

    // Embed only browser-supported passive media, never HTML/SVG artifacts.
    const preview =
      artifact.kind === "screenshot" && /\.(png|jpe?g|webp)$/iu.test(artifact.path)
        ? `<a href="${url}" aria-label="Open ${escape(artifact.id)}"><img src="${url}" alt="${escape(artifact.id)}" loading="lazy"></a>`
        : artifact.kind === "video" && /\.(webm|mp4)$/iu.test(artifact.path)
          ? `<video controls preload="metadata" aria-label="${escape(artifact.id)}" src="${url}"></video>`
          : "";

    return `<figure id="artifact-${escape(artifact.id)}">${preview}<figcaption>${artifactLink(artifact)}<br><span class="meta">${escape(artifact.path)} · ${artifact.bytes.toLocaleString("en-US")} bytes</span></figcaption></figure>`;
  };

  const warning = report.verdict.blockingReason
    ? `<h3>Blocking reason</h3><p>${escape(report.verdict.blockingReason)}</p>`
    : outcome !== report.verdict.outcome
      ? "<h3>Blocking reason</h3><p>The agent reported a pass, but the required evidence package is incomplete.</p>"
      : "";

  const warnings = report.evidence.warnings
    .map((message) => `<li>${escape(message)}</li>`)
    .join("");

  const styleHash = createHash("sha256").update(STYLE).digest("base64");

  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self'; media-src 'self'; style-src 'sha256-${styleHash}'; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<title>QA ${label} — ${escape(report.task.title)}</title><style>${STYLE}</style>
</head><body><main>
<p class="eyebrow">Factory · QA evidence</p><h1>${escape(report.task.title)}</h1>
<section class="result ${outcome}" aria-labelledby="result"><h2 id="result">QA ${label}</h2><p>${counts}</p><p>${escape(report.verdict.summary)}</p>${warning}</section>
${unverified}
<nav aria-label="Report navigation"><a href="#checks">Checks</a><a href="#screenshots">Screenshots (${screenshots.length})</a><a href="#videos">Videos (${videos.length})</a><a href="#artifacts">All artifacts (${manifest.artifacts.length})</a></nav>
<nav aria-label="Report downloads"><a href="report.md">Markdown report</a><a href="report.json">JSON report</a><a href="manifest.json">Artifact manifest</a></nav>
<p class="meta">Generated ${escape(report.generatedAt)} · ${escape(report.attempt.mode)} QA · ${escape(report.attempt.runtime.client)} client / ${escape(report.attempt.runtime.backend)} backend</p>
<section aria-labelledby="checks"><h2 id="checks">Checks</h2>${checks || "<p>No checks were completed.</p>"}</section>
<section aria-labelledby="screenshots"><h2 id="screenshots">Screenshots</h2><div class="grid">${screenshots.map(media).join("\n") || "<p>No screenshots were captured.</p>"}</div></section>
<section aria-labelledby="videos"><h2 id="videos">Videos</h2>${videos.map(media).join("\n") || "<p>No video was captured.</p>"}</section>
<section aria-labelledby="evidence"><h2 id="evidence">Evidence package — ${report.evidence.status}</h2>${warnings ? `<ul>${warnings}</ul>` : "<p>The required evidence package is complete.</p>"}</section>
<section aria-labelledby="artifacts"><h2 id="artifacts">All artifacts</h2><ul class="inventory">${manifest.artifacts.map((artifact) => `<li${["screenshot", "video"].includes(artifact.kind) ? "" : ` id="artifact-${escape(artifact.id)}"`}>${artifactLink(artifact)}<br><span class="meta">${escape(artifact.path)} · ${artifact.bytes.toLocaleString("en-US")} bytes</span></li>`).join("\n")}</ul></section>
<details><summary>Attempt details</summary><dl><dt>Factory task</dt><dd><code>${escape(report.task.id)}</code></dd><dt>QA attempt</dt><dd><code>${escape(report.attempt.id)}</code></dd></dl><p>Download the JSON report for repository revisions and pull-request metadata. Snapshots and logs are downloads, not embedded product pages.</p></details>
</main></body></html>
`;
}
