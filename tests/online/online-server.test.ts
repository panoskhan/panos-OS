import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOnlineServer } from "../../apps/web/src/online-server";

test("owner mutations require a same-origin browser request", async () => {
  const directory = mkdtempSync(join(tmpdir(), "panos-online-csrf-"));
  const previousDataDir = process.env.KHAN_DATA_DIR;
  const root = join(directory, "dist");
  mkdirSync(root);
  writeFileSync(join(root, "index.html"), "<!doctype html><title>test</title>");
  process.env.KHAN_DATA_DIR = join(directory, "data");

  const password = "a-long-test-owner-password";
  const server = createOnlineServer(password, root, false);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;
  const authorization = `Basic ${Buffer.from(`panos:${password}`).toString("base64")}`;
  const payload = JSON.stringify({ enabled: false });

  try {
    const missingBothHeaders = await fetch(`${base}/owner-api/model`, {
      method: "PUT",
      headers: { authorization, "content-type": "application/json" },
      body: payload
    });
    assert.equal(missingBothHeaders.status, 403, "owner mutations without Origin must fail closed");

    const crossSiteWithoutOrigin = await fetch(`${base}/owner-api/model`, {
      method: "PUT",
      headers: { authorization, "sec-fetch-site": "cross-site", "content-type": "application/json" },
      body: payload
    });
    assert.equal(crossSiteWithoutOrigin.status, 403, "Fetch Metadata blocks cross-site mutations even without Origin");

    const crossSite = await fetch(`${base}/owner-api/model`, {
      method: "PUT",
      headers: { authorization, origin: "https://attacker.example", "content-type": "application/json" },
      body: payload
    });
    assert.equal(crossSite.status, 403, "an untrusted Origin is rejected");

    const sameOrigin = await fetch(`${base}/owner-api/model`, {
      method: "PUT",
      headers: { authorization, origin: base, "sec-fetch-site": "same-origin", "content-type": "application/json" },
      body: payload
    });
    assert.equal(sameOrigin.status, 200);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (previousDataDir === undefined) delete process.env.KHAN_DATA_DIR;
    else process.env.KHAN_DATA_DIR = previousDataDir;
    rmSync(directory, { recursive: true, force: true });
  }
});
