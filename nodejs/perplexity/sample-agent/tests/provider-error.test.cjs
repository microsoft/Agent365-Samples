// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { PerplexityClient } = require("../dist/perplexityClient");

test("Perplexity failures reject instead of becoming successful model responses", async (t) => {
  const client = new PerplexityClient("test-only", "sonar", "Test instructions");
  t.mock.method(console, "error", () => {});
  t.mock.method(client.client.chat.completions, "create", async () => {
    throw new Error("Synthetic provider failure");
  });
  await assert.rejects(client.invokeAgent("Test input"), /Synthetic provider failure/);
});
