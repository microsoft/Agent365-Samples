// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.
// A365 Observability — best-effort instrumentation (verify against official sample)

import type { Activity } from "@microsoft/agents-activity";
import {
  shutdownMicrosoftOpenTelemetry,
  useMicrosoftOpenTelemetry,
} from "@microsoft/opentelemetry";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  createAppTokenResolver,
  type ConnectionProvider,
} from "./observability/app-token-resolver";

const GUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export let observabilityEnabled = false;

export function initializeObservability(getConnection: ConnectionProvider): void {
  if (
    process.env["ENABLE_OBSERVABILITY"] !== "true" ||
    process.env["ENABLE_A365_OBSERVABILITY_EXPORTER"] !== "true"
  ) {
    console.info("A365 observability disabled; enable both observability flags to export.");
    return;
  }
  useMicrosoftOpenTelemetry({
    enableConsoleExporters: false,
    resource: resourceFromAttributes({ "service.name": "Perplexity Agent" }),
    a365: {
      enabled: true,
      enableObservabilityExporter: true,
      useS2SEndpoint: true,
      tokenResolver: createAppTokenResolver(getConnection),
      durableDelivery: { enabled: false },
    },
  });
  observabilityEnabled = true;
}

export async function shutdownObservability(): Promise<void> {
  if (observabilityEnabled) await shutdownMicrosoftOpenTelemetry();
}

export function resolveTurnIdentity(activity: Activity) {
  const agentId = activity.recipient?.agenticAppId;
  const tenantId =
    activity.getAgenticTenantId() ??
    activity.conversation?.tenantId ??
    activity.channelData?.tenant?.id;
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
