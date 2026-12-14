// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

using Microsoft.Agents.Builder;
using Microsoft.Agents.Builder.App.UserAuth;
using Microsoft.Agents.Builder.State;
using Microsoft.Agents.Core.Models;
using Microsoft.Agents.CopilotStudio.Client;
using Microsoft.Agents.CopilotStudio.Client.Interfaces;

namespace Agent365CopilotStudioSampleAgent.Client
{
    /// <summary>
    /// Client interface for interacting with Copilot Studio agents.
    /// </summary>
    public interface ICopilotStudioAgentClient
    {
        /// <summary>
        /// Sends a message to the Copilot Studio agent and returns the response.
        /// </summary>
        Task<string> InvokeAgentAsync(string message);
    }

    /// <summary>
    /// Copilot Studio client wrapper that manages conversation lifecycle
    /// and sends/receives messages via the CopilotClient APIs.
    /// </summary>
    public class CopilotStudioAgentClient : ICopilotStudioAgentClient
    {
        private readonly string _conversationIdKey;
        private readonly ICopilotClient _client;
        private readonly ILogger _logger;
        private readonly ITurnState _turnState;
        private string _conversationId = string.Empty;

        public CopilotStudioAgentClient(ICopilotClient client, ILogger logger, ITurnState turnState, string userId)
        {
            _client = client;
            _logger = logger;
            _turnState = turnState;
            ArgumentException.ThrowIfNullOrWhiteSpace(userId);
            _conversationIdKey = $"copilotStudio.conversationId:{Uri.EscapeDataString(userId)}";
            _conversationId = turnState.Conversation.GetValue<string?>(_conversationIdKey, () => null) ?? string.Empty;
        }

        /// <summary>
        /// Sends a message to the Copilot Studio agent and collects the response.
        /// </summary>
        public async Task<string> InvokeAgentAsync(string message)
        {
            var responses = new List<string>();
            var restoredConversation = !string.IsNullOrEmpty(_conversationId);

            try
            {
                for (var attempt = 0; ; attempt++)
                {
                    if (string.IsNullOrEmpty(_conversationId))
                    {
                        await foreach (var activity in _client.StartConversationAsync(false))
                        {
                            RememberConversationId(activity.Conversation?.Id);
                            if (activity.Type == ActivityTypes.Message && !string.IsNullOrEmpty(activity.Text))
                            {
                                responses.Add(activity.Text);
                            }
                        }
                        if (string.IsNullOrWhiteSpace(_conversationId))
                        {
                            _logger.LogDebug("Conversation initialization returned no activity ID; using the SDK-managed session for this turn.");
                        }
                    }

                    try
                    {
                        await foreach (var activity in _client.AskQuestionAsync(message, _conversationId))
                        {
                            RememberConversationId(activity.Conversation?.Id);
                            if (activity.Type == ActivityTypes.Message && !string.IsNullOrEmpty(activity.Text))
                            {
                                responses.Add(activity.Text);
                            }
                        }
                        break;
                    }
                    catch (Exception ex) when (restoredConversation && attempt == 0 && responses.Count == 0
                        && ex is HttpRequestException or InvalidOperationException)
                    {
                        _logger.LogWarning("Restored Copilot Studio conversation failed ({ErrorType}); starting one replacement conversation.", ex.GetType().Name);
                        _conversationId = string.Empty;
                        _turnState.Conversation.SetValue(_conversationIdKey, _conversationId);
                    }
                }

                if (string.IsNullOrWhiteSpace(_conversationId))
                {
                    _logger.LogWarning("Copilot Studio returned no activity conversation ID; the next turn cannot resume this session.");
                }

                return responses.Count > 0
                    ? string.Join("\n", responses)
                    : "No response from Copilot Studio agent.";
            }
            catch (Exception ex)
            {
                _logger.LogError("Copilot Studio request failed ({ErrorType}).", ex.GetType().Name);
                throw;
            }
        }

        private void RememberConversationId(string? conversationId)
        {
            if (!string.IsNullOrWhiteSpace(conversationId))
            {
                _conversationId = conversationId;
                _turnState.Conversation.SetValue(_conversationIdKey, _conversationId);
            }
        }
    }

    /// <summary>
    /// Factory for creating configured Copilot Studio client instances.
    /// Acquires an OBO token and initializes the CopilotClient.
    /// </summary>
    public static class CopilotStudioClientFactory
    {
        /// <summary>
        /// Creates a configured Copilot Studio client with the appropriate auth token.
        /// </summary>
        public static Task<ICopilotStudioAgentClient> CreateAsync(
            UserAuthorization authorization,
            string authHandlerName,
            ITurnContext turnContext,
            IConfiguration configuration,
            IHttpClientFactory httpClientFactory,
            ILogger logger,
            ITurnState turnState)
        {
            // Load connection settings from the "CopilotStudio" config section
            var settings = LoadConnectionSettings(configuration);

            // Create a token provider that acquires tokens via the A365 agentic OBO exchange.
            // This requires testing via A365 Playground (a365 develop-mcp), not the Bot Framework Emulator,
            // because the Playground provides the user token needed for the OBO exchange.
            Func<string, Task<string>> tokenProvider = async (scope) =>
            {
                var token = await authorization.GetTurnTokenAsync(turnContext, authHandlerName);
                if (!string.IsNullOrEmpty(token))
                {
                    return token;
                }

                throw new InvalidOperationException(
                    "Failed to acquire token for Copilot Studio. " +
                    "Send an authenticated agentic request through the configured Agent 365 channel or A365 Playground. " +
                    "Plain Agents Playground, WebChat and Bot Framework Emulator requests are not supported.");
            };

            var copilotClient = new CopilotClient(settings, httpClientFactory, tokenProvider, logger, "WebClient");
            var userId = turnContext.Activity.From?.AadObjectId ?? turnContext.Activity.From?.Id;
            ArgumentException.ThrowIfNullOrWhiteSpace(userId);
            return Task.FromResult<ICopilotStudioAgentClient>(new CopilotStudioAgentClient(copilotClient, logger, turnState, userId));
        }

        private static ConnectionSettings LoadConnectionSettings(IConfiguration configuration)
        {
            var section = configuration.GetSection("CopilotStudio");

            // Use the IConfigurationSection constructor which handles binding automatically
            var settings = new ConnectionSettings(section);

            // Validate that we have enough configuration
            if (string.IsNullOrEmpty(settings.DirectConnectUrl) &&
                (string.IsNullOrEmpty(settings.EnvironmentId) || string.IsNullOrEmpty(settings.SchemaName)))
            {
                throw new InvalidOperationException(
                    "Copilot Studio configuration is missing. Provide either 'DirectConnectUrl' or both 'EnvironmentId' and 'SchemaName' in the 'CopilotStudio' configuration section.");
            }

            return settings;
        }
    }
}
