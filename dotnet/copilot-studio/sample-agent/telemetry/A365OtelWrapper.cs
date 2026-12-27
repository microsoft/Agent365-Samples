// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

using System.Net;
using System.Text.Json;
using Microsoft.Agents.A365.Observability.Hosting.Extensions;
using Microsoft.Agents.A365.Observability.Runtime.Common;
using Microsoft.Agents.A365.Observability.Runtime.Tracing.Contracts;
using Microsoft.Agents.A365.Observability.Runtime.Tracing.Scopes;
using Microsoft.Agents.Builder;
using Microsoft.Agents.Core.Models;
using ObsChannel = Microsoft.Agents.A365.Observability.Runtime.Tracing.Contracts.Channel;
using ObsRequest = Microsoft.Agents.A365.Observability.Runtime.Tracing.Contracts.Request;

namespace Agent365CopilotStudioSampleAgent.telemetry
{
    public sealed class A365ObservationContext
    {
        public InvokeAgentScope? InvokeScope { get; init; }
        public AgentDetails? AgentDetails { get; init; }
        public ObsRequest? Request { get; init; }
        public UserDetails? UserDetails { get; init; }
        public Uri CopilotStudioEndpoint { get; init; } = new("https://api.powerplatform.com");
        public string ModelName { get; init; } = string.Empty;
        public bool IsEnabled => InvokeScope is not null && AgentDetails is not null && Request is not null;
    }

    public static class A365OtelWrapper
    {
        public static async Task InvokeObservedAgentOperation(
            string operationName,
            ITurnContext turnContext,
            IConfiguration configuration,
            ILogger logger,
            IPAddress? clientAddress,
            Func<A365ObservationContext, Task> func,
            string? inputText = null)
        {
            var activity = turnContext.Activity;
            var recipient = activity.Recipient;
            var agentId = recipient?.AgenticAppId;
            var tenantId = recipient?.TenantId ?? activity.Conversation?.TenantId;
            if (!Guid.TryParse(agentId, out var agentGuid) || agentGuid == Guid.Empty
                || !Guid.TryParse(tenantId, out var tenantGuid) || tenantGuid == Guid.Empty)
            {
                logger.LogWarning("A365 observability skipped: the turn has no valid runtime agent and tenant identity.");
                await AgentMetrics.InvokeObservedAgentOperation(operationName, turnContext,
                    () => func(new A365ObservationContext())).ConfigureAwait(false);
                return;
            }

            var obsConfig = configuration.GetSection("Agent365Observability");
            var agenticUserId = !string.IsNullOrWhiteSpace(recipient?.AgenticUserId)
                ? recipient.AgenticUserId
                : recipient?.AadObjectId ?? string.Empty;
            var agenticUserEmail = ResolveEmail(recipient);
            var from = activity.From;
            var callerId = !string.IsNullOrWhiteSpace(from?.AadObjectId)
                ? from.AadObjectId
                : from?.Id ?? string.Empty;
            var callerEmail = ResolveEmail(from);
            var conversationId = activity.Conversation?.Id ?? activity.Id ?? string.Empty;
            var channelName = string.IsNullOrWhiteSpace(activity.ChannelId) ? "web" : activity.ChannelId.ToString();
            var missingIdentity = new List<string>();
            if (string.IsNullOrWhiteSpace(agenticUserId))
            {
                missingIdentity.Add("microsoft.agent.user.id");
            }
            if (string.IsNullOrWhiteSpace(callerId))
            {
                missingIdentity.Add("user.id");
            }
            if (missingIdentity.Count > 0)
            {
                logger.LogWarning("A365 activity identity context is incomplete. Missing fields: {MissingFields}.", string.Join(", ", missingIdentity));
            }
            if (string.IsNullOrWhiteSpace(agenticUserEmail) || string.IsNullOrWhiteSpace(callerEmail))
            {
                logger.LogDebug(
                    "A365 email enrichment is unavailable from this channel (caller: {CallerEmailAvailable}, agent-user: {AgentEmailAvailable}); exporting available identity context.",
                    !string.IsNullOrWhiteSpace(callerEmail),
                    !string.IsNullOrWhiteSpace(agenticUserEmail));
            }

            // Preserve the channel's original identities; never substitute the configured OBS export identity.
            using var baggage = new BaggageBuilder()
                .FromTurnContext(turnContext)
                .TenantId(tenantId!)
                .AgentId(agentId!)
                .AgentName(obsConfig["AgentName"] ?? "Copilot Studio Agent")
                .AgentBlueprintId(obsConfig["AgentBlueprintId"] ?? string.Empty)
                .AgenticUserId(agenticUserId)
                .AgenticUserEmail(agenticUserEmail)
                .UserId(callerId)
                .UserEmail(callerEmail)
                .UserName(from?.Name ?? string.Empty)
                .UserClientIp(clientAddress ?? IPAddress.Any)
                .ConversationId(conversationId)
                .ChannelName(channelName)
                .SessionId(conversationId)
                .Build();

            var agentDetails = new AgentDetails(
                agentId: agentId!,
                agentName: obsConfig["AgentName"] ?? "Copilot Studio Agent",
                agentDescription: obsConfig["AgentDescription"] ?? string.Empty,
                agenticUserId: agenticUserId,
                agenticUserEmail: agenticUserEmail,
                agentBlueprintId: obsConfig["AgentBlueprintId"] ?? string.Empty,
                tenantId: tenantId!);
            var userDetails = new UserDetails(
                userId: callerId,
                userEmail: callerEmail,
                userName: from?.Name ?? string.Empty,
                userClientIP: clientAddress ?? IPAddress.Any);
            var userText = inputText ?? activity.Text?.Trim() ?? string.Empty;
            var request = new ObsRequest(
                content: userText,
                sessionId: conversationId,
                channel: new ObsChannel(channelName),
                conversationId: conversationId);
            var directConnectUrl = configuration["CopilotStudio:DirectConnectUrl"];
            var endpoint = new UriBuilder(string.IsNullOrWhiteSpace(directConnectUrl)
                ? "https://api.powerplatform.com"
                : directConnectUrl)
            {
                Query = string.Empty,
                Fragment = string.Empty,
                UserName = string.Empty,
                Password = string.Empty
            }.Uri;

            using var invokeScope = InvokeAgentScope.Start(
                request,
                new InvokeAgentScopeDetails(endpoint),
                agentDetails,
                new CallerDetails(userDetails));
            invokeScope.RecordInputMessages(new[] { userText });

            try
            {
                await AgentMetrics.InvokeObservedAgentOperation(operationName, turnContext,
                    () => func(new A365ObservationContext
                    {
                        InvokeScope = invokeScope,
                        AgentDetails = agentDetails,
                        Request = request,
                        UserDetails = userDetails,
                        CopilotStudioEndpoint = endpoint,
                        ModelName = $"copilot-studio:{configuration["CopilotStudio:SchemaName"]}"
                    }), createActivity: false).ConfigureAwait(false);
            }
            catch (Exception)
            {
                invokeScope.RecordError(new InvalidOperationException("Agent turn failed."));
                throw;
            }
        }

        private static string ResolveEmail(ChannelAccount? account)
        {
            foreach (var key in new[] { "email", "userPrincipalName" })
            {
                if (account?.Properties?.TryGetValue(key, out var value) == true
                    && value.ValueKind == JsonValueKind.String
                    && value.GetString() is { } email && email.Contains('@'))
                {
                    return email;
                }
            }
            return account?.Id?.Contains('@') == true ? account.Id : string.Empty;
        }
    }
}
