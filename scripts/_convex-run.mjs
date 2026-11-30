/**
 * Run an internal Convex function through the Convex CLI.
 *
 * The migration functions are internal, so they are not reachable from the
 * public deployment URL. The CLI authenticates with your Convex login (or
 * CONVEX_DEPLOY_KEY), which is what gates them now.
 */
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "apps/app");

/** `https://joyful-capybara-123.convex.cloud` -> `joyful-capybara-123`. */
function deploymentNameFromUrl(convexUrl) {
  const host = new URL(convexUrl).hostname;
  const name = host.split(".")[0];
  if (!name || !host.endsWith(".convex.cloud")) {
    throw new Error(`Cannot derive a Convex deployment name from ${convexUrl}`);
  }
  return name;
}

/**
 * @param {string} convexUrl deployment URL the script targets
 * @param {string} functionName e.g. "clerkUserMigration:linkDevClerkIds"
 * @param {Record<string, unknown>} args
 */
export function convexRun(convexUrl, functionName, args) {
  const result = spawnSync(
    "bunx",
    [
      "convex",
      "run",
      functionName,
      JSON.stringify(args),
      "--deployment",
      deploymentNameFromUrl(convexUrl),
    ],
    {
      cwd: appDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 256 * 1024 * 1024,
    },
  );
  if (result.status !== 0) {
    throw new Error(`convex run ${functionName} failed: ${(result.stderr || result.stdout).trim()}`);
  }
  const output = result.stdout.trim();
  return output ? JSON.parse(output) : null;
}
