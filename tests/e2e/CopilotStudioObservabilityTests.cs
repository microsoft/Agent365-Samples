// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Reflection;
using System.Text;
using System.Text.Json;
using Agent365CopilotStudioSampleAgent.Observability;
using Agent365CopilotStudioSampleAgent.Agent;
using Agent365CopilotStudioSampleAgent.Client;
using Agent365CopilotStudioSampleAgent.telemetry;
using Microsoft.Agents.Builder;
using Microsoft.Agents.Core.Models;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Logging;
using Xunit;
using Activity = System.Diagnostics.Activity;
using AgentActivity = Microsoft.Agents.Core.Models.Activity;

namespace Agent365.E2E.Tests;

public class CopilotStudioObservabilityTests
{
    private const string Tenant = "11111111-1111-4111-8111-111111111111";
    private const string Agent = "22222222-2222-4222-8222-222222222222";
    private const string Blueprint = "33333333-3333-4333-8333-333333333333";
    private const string AgentUser = "44444444-4444-4444-8444-444444444444";
    private const string Caller = "55555555-5555-4555-8555-555555555555";
    private const string Prompt = "sample question";
    private const string Reply = "sample reply";

    [Fact]
    public async Task MissingChannelEmailsDoNotWarnWhenIdentityIdsArePresent()
    {
        var logger = new RecordingLogger();
        await RunTurnAsync(new FakeClient(), logger: logger, configureActivity: activity =>
        {
            activity.From.Id = "channel-user";
            activity.Recipient.Id = "channel-agent";
        });
        Assert.DoesNotContain(logger.Entries, entry => entry.Level >= LogLevel.Warning);
        Assert.Contains(logger.Entries, entry => entry.Level == LogLevel.Debug && entry.Message.Contains("email enrichment"));
    }

    [Fact]
    public async Task MissingIdentityWarningNamesFieldsWithoutPersonalData()
    {
        var logger = new RecordingLogger();
        await RunTurnAsync(new FakeClient(), logger: logger, configureActivity: activity =>
        {
            activity.From.AadObjectId = "";
            activity.From.Id = "";
            activity.Recipient.AgenticUserId = "";
            activity.Recipient.AadObjectId = "";
        });
        var warning = Assert.Single(logger.Entries, entry => entry.Level == LogLevel.Warning);
        Assert.Contains("user.id", warning.Message);
        Assert.Contains("microsoft.agent.user.id", warning.Message);
        Assert.DoesNotContain(Agent, warning.Message);
        Assert.DoesNotContain(Tenant, warning.Message);
        Assert.DoesNotContain("@", warning.Message);
    }

    [Fact]
    public async Task EmptyPrimaryIdsUseAvailableChannelIdentityFallbacks()
    {
        var spans = new ConcurrentBag<Activity>();
        using var listener = Listen(spans);
        var logger = new RecordingLogger();
        await RunTurnAsync(new FakeClient(), logger: logger, configureActivity: activity =>
        {
            activity.From.AadObjectId = "";
            activity.From.Id = Caller;
            activity.Recipient.AgenticUserId = "";
            activity.Recipient.AadObjectId = AgentUser;
        });
        Assert.DoesNotContain(logger.Entries, entry => entry.Level >= LogLevel.Warning);
        var invoke = Assert.Single(spans, span => Equals(span.GetTagItem("gen_ai.operation.name"), "invoke_agent"));
        Assert.Equal(Caller, invoke.GetTagItem("user.id"));
        Assert.Equal(AgentUser, invoke.GetTagItem("microsoft.agent.user.id"));
    }

    [Fact]
    public async Task SemanticScopesShareRuntimeIdentityContextAndOneRoot()
    {
        var spans = new ConcurrentBag<Activity>();
        using var listener = Listen(spans);
        var client = new FakeClient();
        await RunTurnAsync(client);

        var semantic = spans.Where(span => span.GetTagItem("gen_ai.operation.name") is not null).ToArray();
        var invoke = Assert.Single(semantic, span => Equals(span.GetTagItem("gen_ai.operation.name"), "invoke_agent"));
        var inference = Assert.Single(semantic, span => Equals(span.GetTagItem("gen_ai.operation.name"), "chat"));
        var tool = Assert.Single(semantic, span => Equals(span.GetTagItem("gen_ai.operation.name"), "execute_tool"));
        Assert.Equal(3, semantic.Length);
        Assert.Equal(default, invoke.ParentSpanId);
        Assert.Equal(invoke.SpanId, inference.ParentSpanId);
        Assert.Equal(inference.SpanId, tool.ParentSpanId);
        foreach (var span in semantic)
        {
            Assert.Equal(invoke.TraceId, span.TraceId);
            Assert.Equal(Agent, span.GetTagItem("gen_ai.agent.id"));
            Assert.Equal("Copilot Studio Agent", span.GetTagItem("gen_ai.agent.name"));
            Assert.Equal(Blueprint, span.GetTagItem("microsoft.a365.agent.blueprint.id"));
            Assert.Equal(Tenant, span.GetTagItem("microsoft.tenant.id"));
            Assert.Equal("conversation", span.GetTagItem("gen_ai.conversation.id"));
            Assert.Equal("msteams", span.GetTagItem("microsoft.channel.name"));
            Assert.Equal(Caller, span.GetTagItem("user.id"));
            Assert.Equal("caller@example.test", span.GetTagItem("user.email"));
            Assert.Equal(AgentUser, span.GetTagItem("microsoft.agent.user.id"));
            Assert.Equal("agent@example.test", span.GetTagItem("microsoft.agent.user.email"));
            Assert.Equal("127.0.0.1", span.GetTagItem("client.address")?.ToString());
        }
        Assert.Equal("copilot-studio:test_schema", inference.GetTagItem("gen_ai.request.model"));
        Assert.Equal("Microsoft Copilot Studio", inference.GetTagItem("gen_ai.provider.name"));
        Assert.Equal("copilot_studio_agent", tool.GetTagItem("gen_ai.tool.name"));
        Assert.Equal("function", tool.GetTagItem("gen_ai.tool.type"));
        Assert.True(Guid.TryParse(tool.GetTagItem("gen_ai.tool.call.id")?.ToString(), out _));
        foreach (var span in new[] { invoke, inference })
        {
            Assert.Contains(Prompt, Assert.IsType<string>(span.GetTagItem("gen_ai.input.messages")));
            Assert.Contains(Reply, Assert.IsType<string>(span.GetTagItem("gen_ai.output.messages")));
        }
        Assert.Contains(Reply, Assert.IsType<string>(tool.GetTagItem("gen_ai.tool.call.result")));
        using var arguments = JsonDocument.Parse(Assert.IsType<string>(tool.GetTagItem("gen_ai.tool.call.arguments")));
        Assert.Equal(Prompt, arguments.RootElement.GetProperty("message").GetString());
        var recorded = string.Join("\n", semantic.SelectMany(span => span.TagObjects.Select(tag => $"{tag.Key}={tag.Value}")));
        Assert.Contains(Prompt, recorded);
        Assert.Contains(Reply, recorded);
        Assert.DoesNotContain("endpoint-credential", recorded);
        Assert.DoesNotContain("endpoint-query-secret", recorded);
        Assert.Equal(Prompt, client.LastMessage);
    }

    [Fact]
    public async Task DownstreamFailureMarksAllSemanticScopesWithoutRecordingCredentialDiagnostics()
    {
        var spans = new ConcurrentBag<Activity>();
        using var listener = Listen(spans);
        var failure = new InvalidOperationException("downstream credential diagnostic");
        var thrown = await Assert.ThrowsAsync<InvalidOperationException>(() => RunTurnAsync(new FakeClient(failure)));
        Assert.Same(failure, thrown);
        var semantic = spans.Where(span => span.GetTagItem("gen_ai.operation.name") is not null).ToArray();
        Assert.Equal(3, semantic.Length);
        Assert.All(semantic, span => Assert.Equal(ActivityStatusCode.Error, span.Status));
        Assert.All(semantic, span =>
        {
            Assert.DoesNotContain("downstream credential diagnostic", span.StatusDescription ?? "");
            Assert.DoesNotContain("downstream credential diagnostic",
                string.Join("\n", span.Events.SelectMany(evt => evt.Tags.Select(tag => $"{tag.Key}={tag.Value}"))));
        });
    }

    [Fact]
    public async Task MissingRuntimeIdentityDoesNotSubstituteConfiguredExportIdentity()
    {
        var spans = new ConcurrentBag<Activity>();
        using var listener = Listen(spans);
        var client = new FakeClient();
        await RunTurnAsync(client, hasIdentity: false);
        Assert.Equal(Prompt, client.LastMessage);
        Assert.DoesNotContain(spans, span => span.GetTagItem("gen_ai.operation.name") is not null);
    }

    [Fact]
    public async Task DifferentIncomingActivitiesRetainTheirOwnExportIdentity()
    {
        const string secondAgent = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        const string secondTenant = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        var spans = new ConcurrentBag<Activity>();
        using var listener = Listen(spans);
        await RunTurnAsync(new FakeClient());
        await RunTurnAsync(new FakeClient(), runtimeAgent: secondAgent, runtimeTenant: secondTenant);
        var semantic = spans.Where(span => span.GetTagItem("gen_ai.operation.name") is not null).ToArray();
        Assert.Equal(6, semantic.Length);
        foreach (var (agent, tenant) in new[] { (Agent, Tenant), (secondAgent, secondTenant) })
        {
            var group = semantic.Where(span => Equals(span.GetTagItem("gen_ai.agent.id"), agent)).ToArray();
            Assert.Equal(3, group.Length);
            Assert.All(group, span => Assert.Equal(tenant, span.GetTagItem("microsoft.tenant.id")));
            Assert.Single(group, span => Equals(span.GetTagItem("gen_ai.operation.name"), "invoke_agent"));
        }
    }

    [Fact]
    public async Task AppTokenFlowUsesBlueprintFmiThenAgentIdentityAndCachesTheResult()
    {
        using var handler = new TokenHandler(AppToken());
        using var provider = Provider(handler);
        var first = await provider.GetTokenAsync(Agent, Tenant);
        Assert.Equal(first, await provider.GetTokenAsync(Agent, Tenant));
        Assert.Equal(2, handler.Requests.Count);
        Assert.Equal(Blueprint, handler.Requests[0]["client_id"]);
        Assert.Equal(Agent, handler.Requests[0]["fmi_path"]);
        Assert.Equal(ObservabilityAppTokenProvider.ExchangeScope, handler.Requests[0]["scope"]);
        Assert.Equal(Agent, handler.Requests[1]["client_id"]);
        Assert.Equal(ObservabilityAppTokenProvider.ObservabilityScope, handler.Requests[1]["scope"]);
        Assert.Equal("blueprint-assertion", handler.Requests[1]["client_assertion"]);
        Assert.All(handler.Requests, request => Assert.Equal("client_credentials", request["grant_type"]));
        Assert.DoesNotContain("client_secret", handler.Requests[1].Keys);
    }

    [Fact]
    public async Task DelegatedObservabilityTokenFailsClosedWithoutSecretDiagnostics()
    {
        using var handler = new TokenHandler(AppToken(delegated: true));
        using var provider = Provider(handler);
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() => provider.GetTokenAsync(Agent, Tenant));
        Assert.Null(error.InnerException);
        Assert.DoesNotContain("test-only-secret", error.ToString());
        Assert.DoesNotContain("blueprint-assertion", error.ToString());
    }

    [Theory]
    [InlineData(Blueprint, Tenant)]
    [InlineData("", Tenant)]
    [InlineData(Agent, "")]
    [InlineData(Agent, "placeholder")]
    public async Task InvalidRuntimeIdentityFailsBeforeAnyTokenRequest(string agentId, string tenantId)
    {
        using var handler = new TokenHandler(AppToken());
        using var provider = Provider(handler);
        await Assert.ThrowsAsync<InvalidOperationException>(() => provider.GetTokenAsync(agentId, tenantId));
        Assert.Empty(handler.Requests);
    }

    private static ActivityListener Listen(ConcurrentBag<Activity> spans)
    {
        var listener = new ActivityListener
        {
            ShouldListenTo = source => source.Name == "Agent365Sdk" || source.Name == AgentMetrics.SourceName,
            Sample = (ref ActivityCreationOptions<ActivityContext> _) => ActivitySamplingResult.AllDataAndRecorded,
            ActivityStopped = spans.Add
        };
        ActivitySource.AddActivityListener(listener);
        return listener;
    }

    private static async Task RunTurnAsync(
        FakeClient client, bool hasIdentity = true, string runtimeAgent = Agent, string runtimeTenant = Tenant,
        ILogger? logger = null, Action<AgentActivity>? configureActivity = null)
    {
        var activity = new AgentActivity
        {
            Type = ActivityTypes.Message,
            Text = Prompt,
            ChannelId = "msteams",
            Recipient = new ChannelAccount(
                id: "agent@example.test", name: "Agent", agenticAppId: hasIdentity ? runtimeAgent : null,
                agenticUserId: AgentUser, tenantId: runtimeTenant),
            From = new ChannelAccount(id: "caller@example.test", name: "Caller", aadObjectId: Caller),
            Conversation = new ConversationAccount { Id = "conversation", TenantId = runtimeTenant }
        };
        configureActivity?.Invoke(activity);
        var context = DispatchProxy.Create<ITurnContext, TurnProxy>();
        ((TurnProxy)(object)context).Activity = activity;
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Agent365Observability:AgentId"] = "ignored-legacy-placeholder",
            ["Agent365Observability:TenantId"] = "ignored-legacy-placeholder",
            ["Agent365Observability:AgentName"] = "Copilot Studio Agent",
            ["Agent365Observability:AgentDescription"] = "Test proxy",
            ["Agent365Observability:AgentBlueprintId"] = Blueprint,
            ["CopilotStudio:SchemaName"] = "test_schema",
            ["CopilotStudio:DirectConnectUrl"] = "https://user:endpoint-credential@example.test/copilot?token=endpoint-query-secret"
        }).Build();
        var method = typeof(MyAgent).GetMethod("InvokeCopilotStudioObservedAsync", BindingFlags.Static | BindingFlags.NonPublic)!;
        await A365OtelWrapper.InvokeObservedAgentOperation(
            "MessageProcessor", context, configuration, logger ?? NullLogger.Instance, IPAddress.Loopback,
            async observation =>
            {
                var result = await (Task<string>)method.Invoke(null, new object[] { client, observation, Prompt })!;
                observation.InvokeScope?.RecordOutputMessages(new[] { result });
            });
    }

    private static ObservabilityAppTokenProvider Provider(TokenHandler handler) =>
        new(new ObservabilityAppTokenOptions(Blueprint, "test-only-secret"), new HttpClient(handler));

    private static string AppToken(bool delegated = false)
    {
        var claims = new Dictionary<string, object>
        {
            ["appid"] = Agent,
            ["tid"] = Tenant,
            ["aud"] = ObservabilityAppTokenProvider.ObservabilityResource,
            ["idtyp"] = "app",
            ["exp"] = DateTimeOffset.UtcNow.AddHours(1).ToUnixTimeSeconds()
        };
        if (delegated)
        {
            claims["scp"] = "Agent365.Observability.OtelWrite";
        }
        static string Encode(string value) =>
            Convert.ToBase64String(Encoding.UTF8.GetBytes(value)).TrimEnd('=').Replace('+', '-').Replace('/', '_');
        return $"{Encode("{}")}.{Encode(JsonSerializer.Serialize(claims))}.signature";
    }

    public class TurnProxy : DispatchProxy
    {
        public AgentActivity Activity { get; set; } = null!;

        protected override object? Invoke(MethodInfo? targetMethod, object?[]? args) =>
            targetMethod?.Name == "get_Activity" ? Activity : throw new NotSupportedException(targetMethod?.Name);
    }

    private sealed class RecordingLogger : ILogger
    {
        public List<(LogLevel Level, string Message)> Entries { get; } = [];
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter) => Entries.Add((logLevel, formatter(state, exception)));
    }

    private sealed class FakeClient(Exception? error = null) : ICopilotStudioAgentClient
    {
        public string? LastMessage { get; private set; }

        public Task<string> InvokeAgentAsync(string message)
        {
            LastMessage = message;
            return error is null ? Task.FromResult(Reply) : Task.FromException<string>(error);
        }
    }

    private sealed class TokenHandler(string token) : HttpMessageHandler
    {
        public List<Dictionary<string, string>> Requests { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var body = await request.Content!.ReadAsStringAsync(cancellationToken);
            Requests.Add(body.Split('&').Select(pair => pair.Split('=', 2))
                .ToDictionary(pair => WebUtility.UrlDecode(pair[0]), pair => WebUtility.UrlDecode(pair[1])));
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(JsonSerializer.Serialize(new
                {
                    access_token = Requests.Count == 1 ? "blueprint-assertion" : token,
                    token_type = "Bearer",
                    expires_in = 3600
                }))
            };
        }
    }
}
