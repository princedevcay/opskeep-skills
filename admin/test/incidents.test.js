import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("incident queue is authenticated, evidence-backed, deduplicated, and review-only", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opskeep-incidents-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const registry = path.join(dir, "registry.json");
  const registryData = JSON.stringify({
    clients: { client_1: { name: "Test account" } },
    agentRuns: {
      run_2: { status: "failed", clientId: "client_1", note: "DO-NOT-COPY-RAW-ERROR", finishedAt: "2026-12-01T11:00:00Z" },
      run_3: { status: "completed", clientId: "client_1" },
    },
  });
  await fs.writeFile(registry, registryData);
  const port = await freePort();
  const server = spawn(process.execPath, ["admin/server.js"], {
    cwd: new URL("../../", import.meta.url),
    env: { ...process.env, OPSKEEP_ADMIN_HOST: "127.0.0.1", OPSKEEP_ADMIN_PORT: String(port),
      OPSKEEP_ADMIN_PASSWORD: "test-instance-password", OPSKEEP_ADMIN_USERNAME: "owner",
      OPSKEEP_STORE_FILE: registry, OPSKEEP_INCIDENTS_FILE: path.join(dir, "incidents.json") },
    stdio: "ignore",
  });
  t.after(() => new Promise((resolve) => {
    if (server.exitCode !== null || server.signalCode) return resolve();
    server.once("exit", resolve);
    server.kill();
  }));
  const base = `http://127.0.0.1:${port}`;
  let guest;
  for (let attempt = 0; attempt < 60; attempt++) {
    try { guest = await fetch(base + "/api/incidents"); break; } catch { await delay(50); }
  }
  assert.equal(guest?.status, 401);
  const login = await fetch(base + "/api/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "owner", password: "test-instance-password" }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const req = (route, method = "GET", body, headers = {}) => fetch(base + route, {
    method, headers: { Cookie: cookie, ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert.match(await (await req("/")).text(), /Incident queue/);
  const list = async () => (await (await req("/api/incidents")).json()).incidents;
  const [run] = await list();
  assert.match(run.title, /Test account/);
  assert.equal(run.reference, "run_2");
  assert.doesNotMatch(JSON.stringify(run), /DO-NOT-COPY/);
  assert.equal((await list()).length, 1);

  const signal = {
    kind: "domain", severity: "high", title: "Client domain renewal", source: "Registrar",
    reference: "example.com renewal 2026", evidence: "The registrar lists the expiration date.",
    dueDate: "2026-12-12", sourceUrl: "https://registrar.example/domains/example.com", owner: "Account owner",
  };
  for (const edit of [{ dueDate: "2026-02-31" }, { sourceUrl: "javascript:alert(1)" },
    { sourceUrl: "https://example.com/pay?token=do-not-save" }, { kind: "__proto__" }, { evidence: " " }]) {
    assert.equal((await req("/api/incidents", "POST", { ...signal, ...edit })).status, 400);
  }
  assert.equal((await req("/api/incidents", "POST", signal, { Origin: "https://different.example" })).status, 403);
  assert.equal((await req("/api/incidents", "POST", signal, { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await fetch(base + "/api/incidents", { method: "POST" })).status, 401);

  const created = await req("/api/incidents", "POST", signal);
  assert.equal(created.status, 201);
  const { incident } = await created.json();
  assert.equal((await list())[0].id, incident.id);
  assert.equal(incident.owner, "Account owner");
  assert.match(incident.nextStep, /registrar/);
  const apiPath = `/api/incidents/${incident.id}`;
  assert.equal((await req(apiPath, "PATCH", { status: "pay" })).status, 400);
  assert.equal((await req("/api/incidents/notice-000000000000000000000000", "PATCH", { status: "open" })).status, 404);
  const marked = await (await req(apiPath, "PATCH", { status: "acknowledged" })).json();
  assert.equal(marked.incident.status, "acknowledged");
  assert.equal(marked.incident.reviewedBy, "owner");
  const again = await req("/api/incidents", "POST", { ...signal, source: "  REGISTRAR ", reference: " Example.com   renewal 2026 ", title: "Retry email" });
  assert.equal(again.status, 200);
  assert.equal((await again.json()).incident.status, "acknowledged");
  assert.equal((await list()).length, 2);
  await req(apiPath, "PATCH", { status: "resolved" });
  assert.equal((await list())[0].status, "resolved");
  await req(apiPath, "PATCH", { status: "open" });
  assert.equal((await list())[0].status, "open");
  const auto = await (await req(`/api/incidents/${run.id}`, "PATCH", { status: "resolved" })).json();
  assert.equal(auto.incident.status, "resolved");

  // A registry re-write by the MCP process does not clear manual or derived review decisions.
  await fs.writeFile(registry, registryData);
  assert.equal((await list()).find((row) => row.id === run.id).status, "resolved");
  assert.equal(await fs.readFile(registry, "utf8"), registryData);
  assert.equal((await fs.stat(path.join(dir, "incidents.json"))).mode & 0o777, 0o600);
});
