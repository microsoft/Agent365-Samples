// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// A365 Observability — best-effort instrumentation (verify against official sample)
import type { TurnContext } from '@microsoft/agents-hosting';
import {
  AgentDetails, A365Request, UserDetails, BaggageBuilder,
  InvokeAgentScope, OutputScope,
} from '@microsoft/opentelemetry';

export interface TurnTelemetry {
  request: A365Request;
  agent: AgentDetails & { agentId: string; tenantId: string };
  user: UserDetails;
}

export function getTurnTelemetry(context: TurnContext, content: string): TurnTelemetry | undefined {
  const { recipient, conversation, from } = context.activity;
  const agentId = recipient?.agenticAppId || process.env.AGENT365_OBS_AGENT_ID;
  const tenantId = recipient?.tenantId || context.activity.getAgenticTenantId?.()
    || conversation?.tenantId || process.env.AGENT365_OBS_TENANT_ID;
  const blueprintId = recipient?.agenticAppBlueprintId
    || process.env.connections__service_connection__settings__clientId;
  const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!agentId || !tenantId || !guid.test(agentId) || !guid.test(tenantId)
    || agentId.toLowerCase() === blueprintId?.toLowerCase()) {
    console.warn('[A365 Observability] Skipping telemetry: no valid runtime agent/tenant identity.');
    return undefined;
  }
  return {
    request: {
      content,
      conversationId: conversation?.id || context.activity.id,
      sessionId: conversation?.id || context.activity.id,
      channel: { name: context.activity.channelId },
    },
    agent: {
      agentId,
      tenantId,
      agentBlueprintId: blueprintId,
      agentName: recipient?.name || 'Copilot Studio Sample Agent',
      agentAUID: recipient?.aadObjectId || recipient?.agenticUserId,
    },
    user: {
      userId: from?.aadObjectId || from?.id,
      userName: from?.name,
      tenantId: from?.tenantId || tenantId,
    },
  };
}

export async function traceAgentTurn(
  context: TurnContext,
  prompt: string,
  action: (telemetry: TurnTelemetry | undefined) => Promise<string>,
): Promise<void> {
  const telemetry = getTurnTelemetry(context, prompt);
  if (!telemetry) {
    await action(undefined);
    return;
  }
  const baggage = new BaggageBuilder()
    .sessionDescription('Copilot Studio integration session')
    .agentId(telemetry.agent.agentId)
    .agentName(telemetry.agent.agentName)
    .agentAuid(telemetry.agent.agentAUID)
    .agentBlueprintId(telemetry.agent.agentBlueprintId)
    .userId(telemetry.user.userId)
    .userName(telemetry.user.userName)
    .conversationId(context.activity.conversation?.id)
    .conversationItemLink(context.activity.serviceUrl)
    .channelName(context.activity.channelId)
    .tenantId(telemetry.agent.tenantId)
    .build();
  try {
    await baggage.run(async () => {
      const scope = InvokeAgentScope.start(telemetry.request, {}, telemetry.agent, { userDetails: telemetry.user });
      try {
        await scope.withActiveSpanAsync(async () => {
          scope.recordInputMessages([prompt]);
          const response = await action(telemetry);
          scope.recordOutputMessages([response]);
          const output = OutputScope.start(
            telemetry.request, { messages: [response] }, telemetry.agent, telemetry.user,
          );
          output.dispose();
        });
      } catch (error) {
        scope.recordError(error instanceof Error ? error : new Error('Agent turn failed.'));
        throw error;
      } finally {
        scope.dispose();
      }
    });
  } finally {
    baggage.dispose();
  }
}
