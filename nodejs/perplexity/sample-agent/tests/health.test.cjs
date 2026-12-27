// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const net = require("node:net");
const { test } = require("node:test");
const path = require("node:path");

test("production health aliases work without presence credentials and messaging still requires JWT", { timeout: 90_000 }, async (t) => {
  const reservation = net.createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));

  const child = spawn(process.execPath, ["dist/index.js"], {
    cwd: path.resolve(__dirname, ".."),
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: "production",
      ENABLE_OBSERVABILITY: "false",
      ENABLE_A365_OBSERVABILITY_EXPORTER: "false",
      PERPLEXITY_API_KEY: "",
      agentic_type: "agentic",
      agentic_scopes: "https://graph.microsoft.com/.default",
      agentic_connectionName: "serviceConnection",
      agentic_altBlueprintConnectionName: "serviceConnection",
      connectionsMap__0__connection: "serviceConnection",
      connectionsMap__0__serviceUrl: "*",
      PRESENCE_CLIENTID: "",
      PRESENCE_CLIENTSECRET: "",
      connections__serviceConnection__settings__clientId: "11111111-1111-4111-8111-111111111111",
      connections__serviceConnection__settings__tenantId: "22222222-2222-4222-8222-222222222222",
      connections__serviceConnection__settings__clientSecret: "test-only",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
  });
  const url = `http://127.0.0.1:${port}`;
  let ready = false;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      assert.fail(`Health test process exited unexpectedly: ${output}`);
    }
    try {
      ready = (await fetch(`${url}/api/health`)).ok;
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
    if (ready) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.ok(ready, `Health test process did not become ready: ${output}`);
  for (const route of ["/health", "/api/health"]) {
    const response = await fetch(`${url}${route}`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).status, "healthy");
  }
  const unauthenticated = await fetch(`${url}/api/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(unauthenticated.status, 401);
});
