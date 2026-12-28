// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { TurnContext } from '@microsoft/agents-hosting';
import type { AgentDetails } from '@microsoft/opentelemetry';

export function captureSensitiveData(): boolean {
  return process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT === 'true';
}

function isIdentity(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
    && value !== '00000000-0000-0000-0000-000000000000';
}

/**
 * Builds the AgentDetails carried by every A365 scope in a turn.
 * Returns null when the runtime agent id or tenant is missing — the
 * OBS token resolver rejects spans whose identity doesn't match its configuration.
 */
export function buildAgentDetails(turnContext: TurnContext): AgentDetails | null {
  const recipient = turnContext?.activity?.recipient as any;
  const agentId: string = recipient?.agenticAppId || process.env.AGENT365_OBS_AGENT_ID || '';
  const tenantId: string = recipient?.tenantId
    || turnContext?.activity?.conversation?.tenantId
    || process.env.AGENT365_OBS_TENANT_ID
    || process.env.agent365Observability__tenantId || '';
  if (!isIdentity(agentId) || !isIdentity(tenantId)) {
    return null;
  }

  return {
    agentId,
    agentName: process.env.agent365Observability__agentName || 'LangChainA365Agent',
    agentDescription: process.env.agent365Observability__agentDescription || '',
    agentAUID: recipient?.aadObjectId ?? '',
    agentEmail: typeof recipient?.agenticUserId === 'string' && /^[^@\s]+@[^@\s]+$/.test(recipient.agenticUserId)
      ? recipient.agenticUserId : '',
    // Blueprint id drives the MAC roll-up view; agentId drives the per-instance view.
    agentBlueprintId: recipient?.agenticAppBlueprintId || process.env.agent365Observability__agentBlueprintId || '',
    tenantId,
  };
}

/** Channel name for MAC Activity; notification turns override it since channelId is not msteams. */
export function resolveChannelName(turnContext: TurnContext, override?: string): string {
  return override || turnContext?.activity?.channelId || 'msteams';
}
