import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOnlineServer } from "../../apps/web/src/online-server";

test("public demo bounds retained tasks and session creation even when cookies are discarded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "panos-demo-budget-"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>Demo</title>");
  const previous = process.env.KHAN_DATA_DIR;
  process.env.KHAN_DATA_DIR = dir;
  const server = createOnlineServer("test-only-password-12345", dir, true);
  if (previous === undefined) delete process.env.KHAN_DATA_DIR;
  else process.env.KHAN_DATA_DIR = previous;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const first = await fetch(base + "/");
    const cookie = first.headers.get("set-cookie")!.split(";")[0];
    for (let i = 0; i < 20; i++) {
      const response = await fetch(base + "/v1/tasks", { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ goal: "Analyze this project" }) });
      assert.equal(response.status, 201);
      await response.text();
    }
    const limited = await fetch(base + "/v1/tasks", { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ goal: "Analyze this project" }) });
    assert.equal(limited.status, 429);
    assert.equal((await limited.json() as { error: string }).error, "demo_limit");
    assert.ok(Number(limited.headers.get("retry-after")) > 0);
    assert.equal((await fetch(base + "/v1/status", { headers: { Cookie: cookie } })).status, 200, "limited visitors can still read their results");
    let admissionStatus = 200;
    for (let i = 0; i < 65 && admissionStatus === 200; i++) {
      const response = await fetch(base + "/");
      admissionStatus = response.status;
      await response.text();
    }
    assert.equal(admissionStatus, 429, "discarding cookies cannot allocate unlimited session stores");
    assert.equal((await fetch(base + "/health")).status, 200, "admission limits do not block health checks");
    const headers = { Authorization: `Basic ${Buffer.from("panos:test-only-password-12345").toString("base64")}` };
    assert.equal((await fetch(base + "/owner-api/overview", { headers })).status, 200, "owner access remains available during public throttling");
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("online host protects the app and API, serves assets, and completes a task on the same origin", async () => {
  const dir = mkdtempSync(join(tmpdir(), "panos-online-"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>Panos OS</title>");
  writeFileSync(join(dir, "app.js"), "console.log('Panos OS')");
  const previous = process.env.KHAN_AUDIT_FILE;
  process.env.KHAN_AUDIT_FILE = join(dir, "audit.jsonl");
  const password = "test-only-password-12345";
  const server = createOnlineServer(password, dir);
  if (previous === undefined) delete process.env.KHAN_AUDIT_FILE;
  else process.env.KHAN_AUDIT_FILE = previous;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { Authorization: `Basic ${Buffer.from(`panos:${password}`).toString("base64")}` };
  try {
    assert.throws(() => createOnlineServer("short", dir), /SITE_PASSWORD/);
    for (const path of ["/", "/app.js", "/v1/status", "/v1/tasks"])
      assert.equal((await fetch(base + path)).status, 401);
    assert.equal((await fetch(base + "/", { headers: { Authorization: "Basic invalid" } })).status, 401);
    assert.equal((await fetch(base + "/health")).status, 200);
    assert.match(await (await fetch(base + "/", { headers })).text(), /Panos OS/);
    assert.match((await fetch(base + "/app.js", { headers })).headers.get("content-type")!, /javascript/);
    assert.equal((await fetch(base + "/missing.js", { headers })).status, 404);
    assert.equal((await fetch(base + "/v1/status", { headers })).status, 200);
    const payload = JSON.stringify({ goal: "Analyze this project and identify engineering tasks." });
    const crossOrigin = await fetch(base + "/v1/tasks", { method: "POST", headers: { ...headers, Origin: "https://other.example", "Content-Type": "application/json" }, body: payload });
    assert.equal(crossOrigin.status, 403);
    const created = await fetch(base + "/v1/tasks", { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: payload });
    assert.equal(created.status, 201);
    const { task } = await created.json() as { task: { id: string } };
    let complete = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      const report = await (await fetch(base + `/v1/tasks/${task.id}`, { headers })).json() as { task: { status: string }; verification: { passed: boolean } };
      if (report.task.status === "completed") { assert.equal(report.verification.passed, true); complete = true; break; }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(complete, true);
    const events = await fetch(base + `/v1/tasks/${task.id}/events`, { headers: { ...headers, Accept: "text/event-stream" } });
    assert.match(events.headers.get("content-type")!, /text\/event-stream/);
    assert.match(await events.text(), /event: end/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("private owner projects and task reports are restored when the online server restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "panos-owner-restart-"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>Panos OS</title>");
  const previous = process.env.KHAN_AUDIT_FILE;
  const headers = { Authorization: `Basic ${Buffer.from("panos:test-only-password-12345").toString("base64")}`, "Content-Type": "application/json" };
  const start = async () => {
    process.env.KHAN_AUDIT_FILE = join(dir, "audit.jsonl");
    const server = createOnlineServer("test-only-password-12345", dir, true);
    if (previous === undefined) delete process.env.KHAN_AUDIT_FILE;
    else process.env.KHAN_AUDIT_FILE = previous;
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  };
  const stop = async (server: ReturnType<typeof createOnlineServer>) => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); };
  let running = await start();
  try {
    const project = await (await fetch(running.base + "/owner-api/projects", { method: "POST", headers: { ...headers, Origin: running.base }, body: JSON.stringify({ name: "Retained project" }) })).json() as { id: string };
    const created = await (await fetch(running.base + "/v1/tasks", { method: "POST", headers, body: JSON.stringify({ goal: "Analyze my private project" }) })).json() as { task: { id: string } };
    await (await fetch(running.base + `/v1/tasks/${created.task.id}/events`, { headers: { ...headers, Accept: "text/event-stream" } })).text();
    await stop(running.server); running = await start();
    assert.equal((await fetch(running.base + "/owner-api/projects/" + project.id, { headers })).status, 200);
    const restored = await (await fetch(running.base + "/v1/tasks/" + created.task.id, { headers })).json() as { task: { status: string } };
    assert.equal(restored.task.status, "completed");
    assert.equal((await fetch(running.base + "/v1/tasks/" + created.task.id)).status, 404);
  } finally { await stop(running.server); rmSync(dir, { recursive: true, force: true }); }
});

test("public demo opens without credentials but blocks settings, automation and approvals", async () => {
  const dir = mkdtempSync(join(tmpdir(), "panos-demo-"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>Public demo</title>");
  const previous = process.env.KHAN_AUDIT_FILE;
  process.env.KHAN_AUDIT_FILE = join(dir, "audit.jsonl");
  const server = createOnlineServer("test-only-password-12345", dir, true);
  if (previous === undefined) delete process.env.KHAN_AUDIT_FILE;
  else process.env.KHAN_AUDIT_FILE = previous;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(base + "/")).status, 200);
    assert.equal((await fetch(base + "/v1/status")).status, 200);
    assert.deepEqual(await (await fetch(base + "/v1/ghost")).json(), { ghosts: [] });
    for (const [method, path] of [["GET", "/v1/settings"], ["POST", "/v1/settings"], ["GET", "/v1/audit"], ["POST", "/v1/ghost"], ["POST", "/v1/swarm"], ["POST", "/v1/voice"], ["POST", "/v1/tasks/t/approve"], ["POST", "/v1/tasks/t/reject"], ["POST", "/v1/tasks/t/cancel"]]) {
      const response = await fetch(base + path, { method });
      assert.equal(response.status, 403, `${method} ${path}`);
      assert.equal(response.headers.has("www-authenticate"), false);
    }
    const response = await fetch(base + "/v1/tasks", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ goal: "Analyze this project" }) });
    assert.equal(response.status, 201);
    const cookie = response.headers.get("set-cookie")!.split(";")[0];
    assert.match(response.headers.get("set-cookie")!, /HttpOnly; SameSite=Lax/);
    const { task } = await response.json() as { task: { id: string } };
    const stranger = await fetch(base + `/v1/tasks/${task.id}`);
    assert.equal(stranger.status, 404, "another visitor cannot read this task");
    const strangerCookie = stranger.headers.get("set-cookie")!.split(";")[0];
    assert.equal((await fetch(base + `/v1/tasks/${task.id}/events`, { headers: { Cookie: strangerCookie, Accept: "text/event-stream" } })).status, 404, "another visitor cannot stream this task");
    assert.equal((await fetch(base + `/v1/tasks/${task.id}`, { headers: { Cookie: "panos_demo=" + "a".repeat(48) } })).status, 404, "an invented cookie cannot select the task's session");
    const stream = await fetch(base + `/v1/tasks/${task.id}/events`, { headers: { Cookie: cookie, Accept: "text/event-stream" } });
    assert.equal(stream.status, 200);
    assert.match(await stream.text(), /event: end/);
    const report = await (await fetch(base + `/v1/tasks/${task.id}`, { headers: { Cookie: cookie } })).json() as { task: { status: string }; verification: { passed: boolean } };
    assert.equal(report.task.status, "completed");
    assert.equal(report.verification.passed, true);
    const headers = { Authorization: `Basic ${Buffer.from("panos:test-only-password-12345").toString("base64")}` };
    assert.equal((await fetch(base + "/v1/settings", { headers })).status, 200);
    assert.equal((await fetch(base + "/owner")).status, 401);
    assert.equal((await fetch(base + "/owner-api/overview")).status, 401);
    assert.equal((await fetch(base + "/owner", { headers })).status, 200);
    const projectResponse = await fetch(base + "/owner-api/projects", { method: "POST", headers: { ...headers, Origin: base, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Owner-only project" }) });
    assert.equal(projectResponse.status, 201);
    const project = await projectResponse.json() as { id: string };
    assert.equal((await fetch(base + "/owner-api/projects/" + project.id)).status, 401);
    assert.equal((await fetch(base + "/owner-api/projects/" + project.id, { headers })).status, 200);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
