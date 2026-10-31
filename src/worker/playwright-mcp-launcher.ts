#!/usr/bin/env -S node --experimental-strip-types
/**
 * Starts the pinned Playwright MCP server for QA with guardQaBrowserCode in place.
 * Arguments pass through unchanged.
 */
import { guardQaBrowserCode } from "./playwright-mcp-guard.ts";

guardQaBrowserCode();

await import(new URL("../../node_modules/@playwright/mcp/cli.js", import.meta.url).href);
