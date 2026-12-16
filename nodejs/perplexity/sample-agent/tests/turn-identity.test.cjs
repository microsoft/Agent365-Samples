// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Activity } = require("@microsoft/agents-activity");
const { resolveTurnIdentity } = require("../dist/observability");

const agentId = "11111111-1111-4111-8111-111111111111";
const tenantId = "22222222-2222-4222-8222-222222222222";
const blueprintId = "33333333-3333-4333-8333-333333333333";
const humanId = "44444444-4444-4444-8444-444444444444";
const agentUserId = "55555555-5555-4555-8555-555555555555";

function activity(recipient = {}, from = {}) {
  return Activity.fromObject({
    type: "message",
    channelId: "msteams",
    recipient: {
      id: "channel-bot",
      agenticAppId: agentId,
      agenticAppBlueprintId: blueprintId,
      agenticUserId: agentUserId,
      ...recipient,
    },
    from: { id: "29:channel-user", aadObjectId: humanId, ...from },
    conversation: { id: "test-conversation", tenantId },
    channelData: { tenant: { id: tenantId } },
  });
}

test("turn identity separates runtime application, blueprint, agent user and human caller", () => {
  assert.deepEqual(resolveTurnIdentity(activity()), {
    agentId,
    tenantId,
    blueprintId,
    callerId: humanId,
    agentUserId,
  });
});

test("channel identities and blueprint IDs cannot become exporting identities", () => {
  assert.equal(resolveTurnIdentity(activity({ agenticAppId: undefined })), undefined);
  assert.equal(resolveTurnIdentity(activity({ agenticAppId: "channel-bot" })), undefined);
  assert.equal(resolveTurnIdentity(activity({ agenticAppId: blueprintId })), undefined);
  assert.equal(
    resolveTurnIdentity(activity({}, { aadObjectId: undefined })).callerId,
    "",
  );
});
