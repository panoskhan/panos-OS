import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import test from "node:test";
import { EcosystemMetrics } from "../../services/ecosystem/src/index";
import { OwnerWorkspace } from "../../services/owner/src/index";
import { ownerRoute } from "../../services/owner/src/http";
import { TaskStore } from "../../services/orchestrator/src/task-store";

async function invoke(path: string, method: string, owner: OwnerWorkspace, metrics: EcosystemMetrics) {
  const req = Readable.from([]) as unknown as IncomingMessage;
  req.url = path; req.method = method;
  let status = 0;
  let raw = "";
  const res = {
    writeHead(code: number) { status = code; return this; },
    end(value?: string) { raw = value ?? ""; return this; },
    setHeader() { return this; }
  } as unknown as ServerResponse;
  await ownerRoute(req, res, owner, new TaskStore(), metrics);
  return { status, body: raw ? JSON.parse(raw) as Record<string, unknown> : null };
}

test("owner-only ecosystem endpoints read cached metrics and collect on explicit refresh", async () => {
  const directory = mkdtempSync(join(tmpdir(), "panos-owner-ecosystem-"));
  try {
    const owner = new OwnerWorkspace(directory);
    const metrics = new EcosystemMetrics(directory, "panoskhan", async () => new Response("[]", { status: 200 }));
    const empty = await invoke("/owner-api/ecosystem", "GET", owner, metrics);
    assert.equal(empty.status, 200);
    assert.equal(empty.body?.current, null);
    const refreshed = await invoke("/owner-api/ecosystem", "POST", owner, metrics);
    assert.equal(refreshed.status, 200);
    assert.equal((refreshed.body as { repositoryCount: number }).repositoryCount, 0);
    const cached = await invoke("/owner-api/ecosystem", "GET", owner, metrics);
    assert.equal((cached.body as { current: { repositoryCount: number } }).current.repositoryCount, 0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
