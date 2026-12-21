// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Activity, ActivityTypes } from '@microsoft/agents-activity';
import { CopilotStudioClient, loadCopilotStudioConnectionSettingsFromEnv } from '@microsoft/agents-copilotstudio-client';
import { Authorization, TurnContext } from '@microsoft/agents-hosting';

// Observability Imports
import {
  InferenceScope,
  InferenceOperationType,
  InferenceDetails,
} from '@microsoft/opentelemetry';
import type { TurnTelemetry } from './observability/turn';

/**
 * Client interface for interacting with Copilot Studio agents.
 */
export interface Client {
  /**
   * Sends a message to the Copilot Studio agent and returns the response.
   * @param message - The message to send to the agent.
   * @returns The agent's response text.
   */
  invokeAgent(message: string): Promise<string>;

  /**
   * Sends a message wrapped in an observability inference scope.
   * @param prompt - The prompt to send to the agent.
   * @returns The agent's response text.
   */
  invokeInferenceScope(prompt: string): Promise<string>;
}

/**
 * Microsoft Copilot Studio (MCS) client wrapper for {@link CopilotStudioClient} that adds observability spans.
 *
 * The "Mcs" prefix stands for "Microsoft Copilot Studio" and indicates that this client is specific
 * to Copilot Studio agents, extending the base CopilotStudioClient with observability instrumentation.
 */
class McsClient implements Client {
  private client: CopilotStudioClient;
  private conversationId: string = '';

  constructor(client: CopilotStudioClient, private readonly telemetry?: TurnTelemetry) {
    this.client = client;
  }

  /**
   * Sends a message to the Copilot Studio agent and collects the response.
   * Uses sendActivityStreaming to handle responses from the agent.
   *
   * @param message - The message to send to the agent.
   * @returns The concatenated text responses from the agent.
   */
  async invokeAgent(message: string): Promise<string> {
    const responses: string[] = [];

    try {
      // If no conversation started yet, start one
      if (!this.conversationId) {
        for await (const activity of this.client.startConversationStreaming()) {
          if (activity.conversation?.id) {
            this.conversationId = activity.conversation.id;
          }
          if (activity.type === ActivityTypes.Message && activity.text) {
            responses.push(activity.text);
          }
        }
      }

      // Create user activity
      const userActivity = Activity.fromObject({
        type: ActivityTypes.Message,
        text: message,
        conversation: { id: this.conversationId }
      });

      // Send message and collect responses
      for await (const activity of this.client.sendActivityStreaming(userActivity, this.conversationId)) {
        if (activity.type === ActivityTypes.Message && activity.text) {
          responses.push(activity.text);
        }
      }

      if (!responses.length) throw new Error('Copilot Studio returned no text response.');
      return responses.join('\n');
    } catch (error) {
      console.error('Error sending message to Copilot Studio:', error);
      throw error;
    }
  }

  /**
   * Sends a message wrapped in an observability inference scope.
   * Records telemetry data for the interaction.
   *
   * @param prompt - The prompt to send to the agent.
   * @returns The agent's response text.
   */
  async invokeInferenceScope(prompt: string): Promise<string> {
    if (!this.telemetry) return this.invokeAgent(prompt);

    const inferenceDetails: InferenceDetails = {
      operationName: InferenceOperationType.CHAT,
      model: 'copilot-studio-agent',
      providerName: 'microsoft-copilot-studio',
    };

    let response = '';
    // A365 Observability — best-effort instrumentation (verify against official sample)
    const scope = InferenceScope.start(
      this.telemetry.request, inferenceDetails, this.telemetry.agent, this.telemetry.user,
    );

    try {
      await scope.withActiveSpanAsync(async () => {
        scope.recordInputMessages([prompt]);
        response = await this.invokeAgent(prompt);
        scope.recordOutputMessages([response]);
        scope.recordFinishReasons(['stop']);
      });
    } catch (error) {
      scope.recordError(error instanceof Error ? error : new Error('Copilot Studio inference failed.'));
      throw error;
    } finally {
      scope.dispose();
    }

    return response;
  }
}

/**
 * Factory function to create a configured Copilot Studio client.
 * Acquires an OBO token and initializes the client with observability.
 *
 * @param authorization - Agent 365 authorization context for token acquisition.
 * @param authHandlerName - The name of the auth handler to use (typically 'agentic').
 * @param turnContext - Bot Framework turn context for the current conversation.
 * @returns A configured Client instance ready for agent interactions.
 *
 * @example
 * ```typescript
 * const client = await getClient(authorization, 'agentic', turnContext);
 * const response = await client.invokeInferenceScope("What's the weather?");
 * ```
 */
export async function getClient(
  authorization: Authorization,
  authHandlerName: string,
  turnContext: TurnContext,
  telemetry?: TurnTelemetry,
): Promise<Client> {
  // Load Copilot Studio connection settings from environment
  const settings = loadCopilotStudioConnectionSettingsFromEnv();

  // Acquire token for Copilot Studio API
  const tokenResult = await authorization.exchangeToken(turnContext, authHandlerName, {
    scopes: ['https://api.powerplatform.com/.default']
  });

  if (!tokenResult?.token) {
    throw new Error('Failed to acquire token for Copilot Studio. User may need to sign in.');
  }

  // Create the Copilot Studio client with the token
  const copilotClient = new CopilotStudioClient(settings, tokenResult.token);
  return new McsClient(copilotClient, telemetry);
}
