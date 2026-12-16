// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.
// A365 Observability — best-effort instrumentation (verify against official sample)

import type { Activity } from "@microsoft/agents-activity";
import { isObservabilityExportEnabled } from "./observability-token-service";

const GUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function isTracingEnabled(): boolean {
  return isObservabilityExportEnabled();
}

export function resolveTurnIdentity(activity: Activity) {
  const agentId =
    activity.recipient?.agenticAppId || process.env["AGENT365_OBS_AGENT_ID"];
  const tenantId =
    activity.recipient?.tenantId ||
    activity.getAgenticTenantId() ||
    activity.conversation?.tenantId ||
    activity.channelData?.tenant?.id ||
    process.env["AGENT365_OBS_TENANT_ID"];
  const blueprintId =
    activity.recipient?.agenticAppBlueprintId ??
    process.env["connections__serviceConnection__settings__clientId"];

  if (
    typeof agentId !== "string" ||
    typeof tenantId !== "string" ||
    !GUID.test(agentId) ||
    !GUID.test(tenantId) ||
    agentId.toLowerCase() === blueprintId?.toLowerCase()
  ) {
    return undefined;
  }

  const callerId = activity.from?.aadObjectId;
  const agentUserId =
    activity.recipient?.aadObjectId ?? activity.recipient?.agenticUserId;
  return {
    agentId,
    tenantId,
    blueprintId: blueprintId && GUID.test(blueprintId) ? blueprintId : "",
    callerId: callerId && GUID.test(callerId) ? callerId : "",
    agentUserId: agentUserId && GUID.test(agentUserId) ? agentUserId : "",
  };
}
