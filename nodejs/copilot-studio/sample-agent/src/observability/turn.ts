// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// A365 Observability — best-effort instrumentation (verify against official sample)
import type { TurnContext } from '@microsoft/agents-hosting';
import {
  AgentDetails, A365Request, UserDetails, BaggageBuilder, BaggageBuilderUtils,
  InvokeAgentScope, OutputScope,
} from '@microsoft/opentelemetry';

export interface TurnTelemetry {
  request: A365Request;
  agent: AgentDetails & { agentId: string; tenantId: string };
  user: UserDetails;
}

export function getTurnTelemetry(context: TurnContext, content: string): TurnTelemetry | undefined {
  const { recipient, conversation, from } = context.activity;
  const agentId = recipient?.agenticAppId;
  const tenantId = recipient?.tenantId || conversation?.tenantId;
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
      agentName: process.env.agent365Observability__agentName || 'Copilot Studio Sample Agent',
      agentAUID: recipient?.agenticUserId,
    },
    user: { userId: from?.aadObjectId, userName: from?.name },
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
  // The distro requires non-optional identity getters; hosting allows undefined.
  const baggage = BaggageBuilderUtils.fromTurnContext(new BaggageBuilder(), {
    activity: {
      ...context.activity,
      isAgenticRequest: () => true,
      getAgenticInstanceId: () => telemetry.agent.agentId,
      getAgenticTenantId: () => telemetry.agent.tenantId,
      getAgenticUser: () => telemetry.agent.agentAUID || '',
    },
    turnState: context.turnState,
  })
    .sessionDescription('Copilot Studio integration session').build();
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
