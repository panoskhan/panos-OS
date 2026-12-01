import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EcosystemMetrics, EcosystemMetricsError } from "../../services/ecosystem/src/index";

function repo(name: string, overrides: Record<string, unknown> = {}) {
  return {
    name, full_name: `panoskhan/${name}`, html_url: `https://github.com/panoskhan/${name}`,
    description: null, stargazers_count: 10, forks_count: 2, watchers_count: 10,
    open_issues_count: 1, language: "TypeScript", fork: false, archived: false,
    created_at: "2025-01-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z",
    pushed_at: "2026-12-01T00:00:00Z", default_branch: "main", license: { spdx_id: "MIT" },
    ...overrides
  };
}

test("collects public owned repositories, aggregates evidence and persists a daily snapshot", async () => {
  const directory = mkdtempSync(join(tmpdir(), "panos-ecosystem-"));
  try {
    const metrics = new EcosystemMetrics(directory, "panoskhan", async () => new Response(JSON.stringify([
      repo("panos-os"), repo("forked-lib", { fork: true, stargazers_count: 5, language: "Python" })
    ]), { status: 200, headers: { "x-ratelimit-remaining": "58" } }));
    const snapshot = await metrics.refresh();
    assert.equal(snapshot.repositoryCount, 2);
    assert.equal(snapshot.originalRepositoryCount, 1);
    assert.equal(snapshot.forkRepositoryCount, 1);
    assert.equal(snapshot.stars, 15);
    assert.equal(snapshot.forks, 4);
    assert.equal(snapshot.coverage.complete, true);
    assert.equal(metrics.read().history.length, 1);
    assert.equal(new EcosystemMetrics(directory).read().current?.repositoryCount, 2);
    const raw = readFileSync(join(directory, "ecosystem-metrics.json"), "utf8");
    assert.match(raw, /GitHub REST API/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("preserves the last good snapshot when GitHub is rate limited", async () => {
  const directory = mkdtempSync(join(tmpdir(), "panos-ecosystem-limit-"));
  try {
    let limited = false;
    const metrics = new EcosystemMetrics(directory, "panoskhan", async () => limited
      ? new Response("{}", { status: 403, headers: { "x-ratelimit-reset": "1790000000" } })
      : new Response(JSON.stringify([repo("first")]), { status: 200 }));
    await metrics.refresh();
    limited = true;
    await assert.rejects(metrics.refresh(), error => error instanceof EcosystemMetricsError && error.status === 429);
    assert.equal(metrics.read().current?.repositoryCount, 1);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("does not claim full coverage when the safety pagination cap is reached", async () => {
  const directory = mkdtempSync(join(tmpdir(), "panos-ecosystem-partial-"));
  try {
    let calls = 0;
    const metrics = new EcosystemMetrics(directory, "panoskhan", async () => {
      calls++;
      return new Response(JSON.stringify(Array.from({ length: 100 }, (_, i) => repo(`repo-${calls}-${i}`))), { status: 200 });
    });
    const snapshot = await metrics.refresh();
    assert.equal(calls, 10);
    assert.equal(snapshot.repositoryCount, 1000);
    assert.equal(snapshot.coverage.complete, false);
    assert.match(snapshot.coverage.note, /lower bounds/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("retains snapshots by a 90-day calendar window, not by snapshot count", async () => {
  const directory = mkdtempSync(join(tmpdir(), "panos-ecosystem-retention-"));
  try {
    const old = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000).toISOString();
    const recent = new Date(Date.now() - 80 * 24 * 60 * 60 * 1000).toISOString();
    writeFileSync(join(directory, "ecosystem-metrics.json"), JSON.stringify({
      version: 1, current: null, history: [
        { capturedAt: old }, { capturedAt: recent }
      ]
    }));
    const metrics = new EcosystemMetrics(directory, "panoskhan", async () =>
      new Response("[]", { status: 200 }));
    assert.equal(metrics.read().history.length, 1);
    assert.equal(metrics.read().history[0].capturedAt, recent);
    await metrics.refresh();
    const history = metrics.read().history;
    assert.equal(history.length, 2);
    assert.ok(history.every(item => Date.parse(item.capturedAt) >= Date.now() - 90 * 24 * 60 * 60 * 1000));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("does not publish an in-memory snapshot when atomic persistence fails", async () => {
  const directory = mkdtempSync(join(tmpdir(), "panos-ecosystem-save-failure-"));
  try {
    const blocked = join(directory, "blocked");
    mkdirSync(join(blocked, "ecosystem-metrics.json"), { recursive: true });
    const metrics = new EcosystemMetrics(blocked, "panoskhan", async () =>
      new Response(JSON.stringify([repo("unsaved")]), { status: 200 }));
    await assert.rejects(metrics.refresh());
    assert.equal(metrics.read().current, null);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
