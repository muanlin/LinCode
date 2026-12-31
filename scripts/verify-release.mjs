// Verify the exact formal source before building or publishing any release.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export function validateCandidate({ tag, sha, tagSha, masterSha, subject, version, lock }) {
  assert.match(tag, /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/, "Not a formal version tag");
  assert.equal(sha, tagSha, "Checkout does not match tag");
  assert.equal(sha, masterSha, "Tag must reference the current master commit");
  assert.equal(subject, tag.slice(1), "Formal commit subject must be the version");
  assert.equal(version, tag.slice(1), "Package version does not match tag");
  assert.equal(lock.version, version, "Lockfile version differs");
  assert.equal(lock.packages?.[""]?.version, version, "Lockfile root version differs");
}

export function validateCI(jobs, steps) {
  for (const os of ["ubuntu-latest", "windows-latest"]) {
    const job = jobs.find((entry) => entry.name === `verify (${os}, 24)`);
    assert.equal(job?.conclusion, "success", `Missing successful ${os} CI`);
    for (const step of steps) {
      assert.equal(job.steps?.find((item) => item.name === step)?.conclusion, "success",
        `CI step not successful: ${os}: ${step}`);
    }
  }
}

function run(command, args) {
  return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function git(...args) { return run("git", args); }
function gh(...args) { return run("gh", args); }

function main() {
  const tag = process.env.RELEASE_TAG ?? "";
  assert.match(tag, /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/, "Not a formal version tag");
  const repo = process.env.GITHUB_REPOSITORY;
  assert.ok(repo, "Missing GitHub repository");
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  const sha = git("rev-parse", "HEAD");
  validateCandidate({
    tag, sha, tagSha: git("rev-parse", "--verify", `refs/tags/${tag}^{commit}`),
    masterSha: git("rev-parse", "--verify", "refs/remotes/origin/master^{commit}"),
    subject: git("show", "-s", "--format=%s", sha), version: pkg.version,
    lock: JSON.parse(readFileSync("package-lock.json", "utf8"))
  });
  const runs = JSON.parse(gh("run", "list", "--repo", repo, "--workflow", "ci.yml",
    "--branch", "master", "--commit", sha, "--limit", "20",
    "--json", "status,conclusion,databaseId,headSha,event"));
  const ci = runs.find((entry) => entry.headSha === sha &&
    ["push", "workflow_dispatch"].includes(entry.event));
  assert.equal(ci?.status, "completed", "Exact master CI is not complete");
  assert.equal(ci?.conclusion, "success", "Exact master CI failed");
  const { jobs } = JSON.parse(gh("run", "view", String(ci.databaseId), "--repo", repo, "--json", "jobs"));
  validateCI(jobs, ["Install dependencies", "TypeScript typecheck", "Build dist bundle",
    "Smoke test built CLI", "Run test suite", "Verify npm package tarball",
    pkg.name === "lineda" ? "Verify LinEDA plugin package" : "Verify external npm plugin examples"]);
  const existing = gh("api", "--paginate", `repos/${repo}/releases?per_page=100`, "--jq", ".[].tag_name");
  assert.ok(!existing.split(/\r?\n/).includes(tag), "Release already exists; do not overwrite public assets or a draft");
  console.log(`Verified ${tag} at ${sha}; CI ${ci.databaseId}`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
