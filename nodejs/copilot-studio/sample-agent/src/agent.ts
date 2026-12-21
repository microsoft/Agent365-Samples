// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { TurnState, AgentApplication, TurnContext, MemoryStorage } from '@microsoft/agents-hosting';
import { Activity, ActivityTypes } from '@microsoft/agents-activity';

// Notification Imports
import '@microsoft/agents-a365-notifications';
import { AgentNotificationActivity, NotificationType, createEmailResponseActivity } from '@microsoft/agents-a365-notifications';

// A365 Observability — best-effort instrumentation (verify against official sample)
import { traceAgentTurn } from './observability/turn';

import { Client, getClient } from './client';

/**
 * MyAgent - Agent 365 sample that integrates with Microsoft Copilot Studio.
 *
 * This agent demonstrates how to:
 * - Receive notifications from Agent 365 (email, Teams, etc.)
 * - Forward messages to a Copilot Studio agent
 * - Return responses through the Agent 365 SDK
 * - Integrate with Agent 365 observability
 */
export class MyAgent extends AgentApplication<TurnState> {
  static authHandlerName: string = 'agentic';

  constructor() {
    super({
      storage: new MemoryStorage(),
      authorization: {
        agentic: { type: 'agentic'}
      }
    });

    // Route agent notifications (email, Teams, etc.)
    this.onAgentNotification("agents:*", async (context: TurnContext, state: TurnState, agentNotificationActivity: AgentNotificationActivity) => {
      await this.handleAgentNotificationActivity(context, state, agentNotificationActivity);
    });

    // Handle direct messages
    this.onActivity(ActivityTypes.Message, async (context: TurnContext, state: TurnState) => {
      await this.handleAgentMessageActivity(context, state);
    });

    // Handle install and uninstall events
    this.onActivity(ActivityTypes.InstallationUpdate, async (context: TurnContext, state: TurnState) => {
      await this.handleInstallationUpdateActivity(context, state);
    });
  }

  /**
   * Handles incoming user messages and sends responses via Copilot Studio.
   */
  async handleAgentMessageActivity(turnContext: TurnContext, state: TurnState): Promise<void> {
    const userMessage = turnContext.activity.text?.trim() || '';

    console.log('Copilot Studio message turn received.');

    if (!userMessage) {
      await turnContext.sendActivity('Please send me a message and I\'ll forward it to Copilot Studio!');
      return;
    }

    await turnContext.sendActivity('Got it — working on it…');

    // Send typing indicator immediately (awaited so it arrives before the LLM call starts).
    await turnContext.sendActivity({ type: 'typing' } as Activity);

    // Background loop refreshes the "..." animation every ~4s (it times out after ~5s).
    // Only visible in 1:1 and small group chats.
    let typingInterval: ReturnType<typeof setInterval> | undefined;
    const startTypingLoop = () => {
      typingInterval = setInterval(() => {
        turnContext.sendActivity({ type: 'typing' } as Activity).catch(() => {
          console.warn('Unable to refresh the typing indicator.');
        });
      }, 4000);
    };
    const stopTypingLoop = () => { clearInterval(typingInterval); };

    startTypingLoop();

    try {
      await traceAgentTurn(turnContext, userMessage, async (telemetry) => {
        const client: Client = await getClient(this.authorization, MyAgent.authHandlerName, turnContext, telemetry);
        const response = await client.invokeInferenceScope(userMessage);
        await turnContext.sendActivity(response);
        return response;
      });
    } catch (error) {
      console.error('Copilot Studio query error:', error);
      await turnContext.sendActivity('Unable to communicate with Copilot Studio. Please try again later.');
    } finally {
      stopTypingLoop();
    }
  }

  /**
   * Routes agent notifications to the appropriate handler based on notification type.
   */
  async handleAgentNotificationActivity(
    context: TurnContext,
    state: TurnState,
    agentNotificationActivity: AgentNotificationActivity
  ): Promise<void> {
    switch (agentNotificationActivity.notificationType) {
      case NotificationType.EmailNotification:
        await this.handleEmailNotification(context, state, agentNotificationActivity);
        break;
      default:
        console.log(`Received notification of type: ${agentNotificationActivity.notificationType}`);
        await context.sendActivity(`Received notification of type: ${agentNotificationActivity.notificationType}`);
    }
  }

  /**
   * Handles email notifications by forwarding the email content to Copilot Studio
   * and returning the response via createEmailResponseActivity.
   */
  private async handleEmailNotification(
    context: TurnContext,
    state: TurnState,
    activity: AgentNotificationActivity
  ): Promise<void> {
    const emailNotification = activity.emailNotification;

    if (!emailNotification) {
      const errorResponse = createEmailResponseActivity('I could not find the email notification details.');
      await context.sendActivity(errorResponse);
      return;
    }

    try {
      // Build a prompt with the email context
      const emailPrompt = `You have received an email from ${context.activity.from?.name || 'unknown sender'}. ` +
        `Email ID: '${emailNotification.id}', ` +
        `Conversation ID: '${emailNotification.conversationId}'. ` +
        `Please process this email and provide a helpful response.`;

      await traceAgentTurn(context, emailPrompt, async (telemetry) => {
        const client: Client = await getClient(this.authorization, MyAgent.authHandlerName, context, telemetry);
        const response = await client.invokeInferenceScope(emailPrompt);
        await context.sendActivity(createEmailResponseActivity(response));
        return response;
      });
    } catch (error) {
      console.error('Email notification error:', error);
      const errorResponse = createEmailResponseActivity('Unable to process your email at this time.');
      await context.sendActivity(errorResponse);
    }
  }
  /**
   * Handles agent installation and removal events.
   */
  async handleInstallationUpdateActivity(turnContext: TurnContext, state: TurnState): Promise<void> {
    if (turnContext.activity.action === 'add') {
      await turnContext.sendActivity('Thank you for hiring me! Looking forward to assisting you in your professional journey!');
    } else if (turnContext.activity.action === 'remove') {
      await turnContext.sendActivity('Thank you for your time, I enjoyed working with you.');
    }
  }
}

// Export singleton instance for use by index.ts
export const agentApplication = new MyAgent();
