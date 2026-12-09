// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

using Microsoft.Agents.A365.Observability.Hosting.Caching;
using Microsoft.Agents.A365.Observability.Runtime.Common;
using Microsoft.Agents.A365.Observability.Runtime.Tracing.Contracts;
using Microsoft.Agents.A365.Observability.Runtime.Tracing.Scopes;
using Microsoft.Agents.A365.Runtime.Utils;
using Microsoft.Agents.Builder;
using Microsoft.Agents.Builder.App.UserAuth;
using Microsoft.Agents.Builder.State;
using ObsChannel = Microsoft.Agents.A365.Observability.Runtime.Tracing.Contracts.Channel;
using ObsRequest = Microsoft.Agents.A365.Observability.Runtime.Tracing.Contracts.Request;

namespace Agent365CopilotStudioSampleAgent.telemetry
{
    /// <summary>
    /// Per-turn A365 observability handles, so nested scopes (tool / inference) can attach to the
    /// same agent, caller and request as the turn's <c>invoke_agent</c> span.
    /// </summary>
    public sealed class A365ObservationContext
    {
        public InvokeAgentScope? InvokeScope { get; init; }

        public AgentDetails? AgentDetails { get; init; }

        public ObsRequest? Request { get; init; }

        public UserDetails? UserDetails { get; init; }

        public bool CaptureContent { get; init; }

        public bool IsEnabled => InvokeScope is not null && AgentDetails is not null && Request is not null;
    }

    public static class A365OtelWrapper
    {
        public static async Task InvokeObservedAgentOperation(
            string operationName,
            ITurnContext turnContext,
            ITurnState turnState,
            IExporterTokenCache<AgenticTokenStruct>? agentTokenCache,
            UserAuthorization authSystem,
            string authHandlerName,
            IConfiguration configuration,
            ILogger? logger,
            Func<A365ObservationContext, Task> func
            )
        {
            await AgentMetrics.InvokeObservedAgentOperation(
                operationName,
                turnContext,
                async () =>
                {
                    (string? agentId, string? tenantId) = await ResolveTenantAndAgentId(turnContext, authSystem, authHandlerName, logger).ConfigureAwait(false);

                    // A placeholder identity yields orphan spans the exporter cannot authenticate,
                    // so skip observability for the turn instead of emitting them.
                    if (string.IsNullOrWhiteSpace(agentId) || string.IsNullOrWhiteSpace(tenantId))
                    {
                        logger?.LogWarning("A365 observability skipped for this turn — agent or tenant id could not be resolved.");
                        await func(new A365ObservationContext()).ConfigureAwait(false);
                        return;
                    }

                    using var baggageScope = new BaggageBuilder()
                    .TenantId(tenantId)
                    .AgentId(agentId)
                    .Build();

                    try
                    {
                        agentTokenCache?.RegisterObservability(agentId, tenantId, new AgenticTokenStruct(
                            userAuthorization: authSystem,
                            turnContext: turnContext,
                            authHandlerName: authHandlerName),
                            EnvironmentUtils.GetObservabilityAuthenticationScope());
                    }
                    catch (Exception ex)
                    {
                        logger?.LogWarning(ex, "There was an error registering for observability.");
                    }

                    var obsConfig = configuration.GetSection("Agent365Observability");
                    var captureContent = obsConfig.GetValue("CaptureContent", false);

                    // AgentId is the runtime agentic instance; the blueprint id is a separate tag that
                    // MAC uses to roll instances up, and it can only come from config.
                    var blueprintId = obsConfig["AgentBlueprintId"] ?? string.Empty;
                    if (string.IsNullOrEmpty(blueprintId))
                    {
                        logger?.LogWarning("Agent365Observability:AgentBlueprintId is empty — MAC will show per-instance activity with no blueprint roll-up.");
                    }

                    var agentDetails = new AgentDetails(
                        agentId: agentId,
                        agentName: obsConfig["AgentName"] ?? "Copilot Studio Agent",
                        agentDescription: obsConfig["AgentDescription"] ?? string.Empty,
                        agentBlueprintId: blueprintId,
                        tenantId: tenantId);

                    var from = turnContext.Activity?.From;
                    var userDetails = new UserDetails(
                        userId: from?.AadObjectId ?? from?.Id ?? "unknown",
                        userEmail: ResolveCallerUpn(from?.Id),
                        userName: from?.Name ?? "unknown");

                    var userText = turnContext.Activity?.Text ?? string.Empty;
                    var conversationId = turnContext.Activity?.Conversation?.Id ?? "unknown";
                    var request = new ObsRequest(
                        content: captureContent ? userText : string.Empty,
                        sessionId: conversationId,
                        channel: new ObsChannel(turnContext.Activity?.ChannelId ?? "msteams"),
                        conversationId: conversationId);

                    // Trace metadata only. Built from the blueprint GUID because display names are
                    // free-form and can throw UriFormatException.
                    var endpointUri = string.IsNullOrEmpty(blueprintId)
                        ? new Uri("https://agent.invalid/")
                        : new Uri($"https://{blueprintId}.agent.invalid/");

                    using var invokeScope = InvokeAgentScope.Start(
                        request: request,
                        scopeDetails: new InvokeAgentScopeDetails(endpoint: endpointUri),
                        agentDetails: agentDetails,
                        callerDetails: new CallerDetails(userDetails: userDetails));

                    if (captureContent)
                    {
                        invokeScope.RecordInputMessages(new[] { userText });
                    }

                    await func(new A365ObservationContext
                    {
                        InvokeScope = invokeScope,
                        AgentDetails = agentDetails,
                        Request = request,
                        UserDetails = userDetails,
                        CaptureContent = captureContent
                    }).ConfigureAwait(false);
                }).ConfigureAwait(false);
        }

        // From.Id carries the UPN on notification / @mention / email turns, but an MRI in direct chats.
        private static string ResolveCallerUpn(string? fromId)
            => !string.IsNullOrEmpty(fromId) && fromId.Contains('@') ? fromId : string.Empty;

        private static async Task<(string? agentId, string? tenantId)> ResolveTenantAndAgentId(
            ITurnContext turnContext,
            UserAuthorization authSystem,
            string authHandlerName,
            ILogger? logger)
        {
            string? agentId = null;

            if (turnContext.Activity.IsAgenticRequest())
            {
                agentId = turnContext.Activity.GetAgenticInstanceId();
            }
            else if (authSystem != null && !string.IsNullOrEmpty(authHandlerName))
            {
                try
                {
                    var token = await authSystem.GetTurnTokenAsync(turnContext, authHandlerName).ConfigureAwait(false);
                    if (!string.IsNullOrEmpty(token))
                    {
                        agentId = Utility.ResolveAgentIdentity(turnContext, token);
                    }
                }
                catch (Exception ex)
                {
                    logger?.LogDebug(ex, "Could not resolve the agent id from the OBO token.");
                }
            }

            var tenantId = turnContext?.Activity?.Conversation?.TenantId ?? turnContext?.Activity?.Recipient?.TenantId;

            return (agentId, tenantId);
        }
    }
}
