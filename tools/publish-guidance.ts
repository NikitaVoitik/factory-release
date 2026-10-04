import { publishAgentGuidance } from "../src/worker/agent-guidance.ts";

const [directory, bucket, region, ...extra] = process.argv.slice(2);

if (!directory || !bucket || !region || extra.length) {
  throw new Error("Usage: node tools/publish-guidance.ts <directory> <bucket> <region>");
}

await publishAgentGuidance(directory, bucket, region);

console.log("Current agent guidance published.");
