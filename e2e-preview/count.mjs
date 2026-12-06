/* global process, console */
// Reads Playwright's JSON report and writes the gate result to $GITHUB_OUTPUT.
// Passes only when every test passed on its first and only attempt, nothing
// was skipped, and at least one signed-in and one signed-out check ran.
import { readFileSync, appendFileSync } from "node:fs";

const file = process.argv[2];
let report = null;
try {
  report = JSON.parse(readFileSync(file, "utf8"));
} catch (e) {
  console.error(`FAIL could not read Playwright report ${file}: ${e?.message || e}`);
}

const tests = [];
const walk = (suite) => {
  for (const spec of suite.specs || []) for (const t of spec.tests || []) tests.push({ title: spec.title, t });
  for (const s of suite.suites || []) walk(s);
};
for (const s of report?.suites || []) walk(s);

const passed = ({ t }) => t.status === "expected" && t.results.length === 1 && t.results[0].status === "passed";
const count = (prefix) => tests.filter((x) => x.title.startsWith(prefix) && passed(x)).length;
const signedIn = count("signed-in:");
const signedOut = count("signed-out:");
const bad = tests.filter((x) => !passed(x));
const ok = Boolean(report) && tests.length > 0 && bad.length === 0 && (report.errors || []).length === 0
  && signedIn > 0 && signedOut > 0 && signedIn + signedOut === tests.length;

const lines = tests.map((x) => `- ${passed(x) ? "PASS" : "FAIL"} ${x.title}`);
const summary = ["## Preview signed-in UI", `Signed-in checks passed: ${signedIn}`, `Signed-out checks passed: ${signedOut}`, "", ...lines].join("\n");
process.stdout.write(`${summary}\n`);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
if (process.env.GITHUB_OUTPUT)
  appendFileSync(process.env.GITHUB_OUTPUT, `signed_in=${signedIn}\nsigned_out=${signedOut}\nresult=${ok ? "success" : "failure"}\n`);
process.exit(ok ? 0 : 1);
