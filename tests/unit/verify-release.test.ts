import test from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error Node ESM release script
import { validateCandidate, validateCI } from "../../scripts/verify-release.mjs";

test("formal release candidate requires exact master, tag, subject, package and lock", () => {
  const good = { tag: "v1.9.2", sha: "abc", tagSha: "abc", masterSha: "abc",
    subject: "1.9.2", version: "1.9.2", lock: { version: "1.9.2", packages: { "": { version: "1.9.2" } } } };
  validateCandidate(good);
  for (const patch of [{ tag: "v1.9.2-beta.0.1" }, { tag: "v01.9.2" }, { tagSha: "wrong" },
    { masterSha: "wrong" }, { subject: "1.9.2-wip.0.1" }, { version: "1.9.3" },
    { lock: { version: "1.9.2", packages: { "": { version: "1.9.1" } } } }]) {
    assert.throws(() => validateCandidate({ ...good, ...patch }));
  }
});

test("CI requires both platforms and actual success for each required step", () => {
  const make = (os: string, conclusion = "success", step = "success") =>
    ({ name: `verify (${os}, 24)`, conclusion, steps: [{ name: "Run test suite", conclusion: step }] });
  const linux = make("ubuntu-latest");
  const windows = make("windows-latest");
  validateCI([linux, windows], ["Run test suite"]);
  assert.throws(() => validateCI([linux], ["Run test suite"]));
  assert.throws(() => validateCI([linux, make("windows-latest", "failure")], ["Run test suite"]));
  assert.throws(() => validateCI([linux, make("windows-latest", "success", "skipped")], ["Run test suite"]));
  assert.throws(() => validateCI([linux, windows], ["Missing step"]));
});
