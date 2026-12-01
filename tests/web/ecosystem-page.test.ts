import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOnlineServer } from "../../apps/web/src/online-server";

test("ecosystem dashboard and cached metrics remain owner-authenticated", async () => {
  const directory = mkdtempSync(join(tmpdir(), "panos-ecosystem-page-"));
  writeFileSync(join(directory, "index.html"), "<!doctype html><title>KHAN</title>");
  const previousAudit = process.env.KHAN_AUDIT_FILE;
  const previousData = process.env.KHAN_DATA_DIR;
  process.env.KHAN_AUDIT_FILE = join(directory, "audit.jsonl");
  process.env.KHAN_DATA_DIR = directory;
  const password = "test-only-password-ecosystem";
  const server = createOnlineServer(password, directory, true);
  if (previousAudit === undefined) delete process.env.KHAN_AUDIT_FILE; else process.env.KHAN_AUDIT_FILE = previousAudit;
  if (previousData === undefined) delete process.env.KHAN_DATA_DIR; else process.env.KHAN_DATA_DIR = previousData;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { Authorization: `Basic ${Buffer.from(`panos:${password}`).toString("base64")}` };
  try {
    assert.equal((await fetch(base + "/ecosystem")).status, 401);
    const page = await fetch(base + "/ecosystem", { headers });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Ecosystem intelligence/);
    assert.equal((await fetch(base + "/owner-api/ecosystem")).status, 401);
    const cached = await fetch(base + "/owner-api/ecosystem", { headers });
    assert.equal(cached.status, 200);
    assert.equal((await cached.json() as { current: unknown }).current, null);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});
