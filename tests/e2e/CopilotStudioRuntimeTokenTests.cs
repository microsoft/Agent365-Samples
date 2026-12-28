// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

using System.Net;
using System.Text;
using System.Text.Json;
using Agent365CopilotStudioSampleAgent.Observability;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace Agent365.E2E.Tests;

public class CopilotStudioRuntimeTokenTests
{
    private const string Agent = "22222222-2222-4222-8222-222222222222";
    private const string OtherAgent = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    private const string Tenant = "11111111-1111-4111-8111-111111111111";
    private const string OtherTenant = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    private const string Blueprint = "33333333-3333-4333-8333-333333333333";

    [Theory]
    [InlineData(null)]
    [InlineData("<AGENT-INSTANCE-APP-ID>")]
    [InlineData(Blueprint)]
    public void StartupNeedsOnlyBlueprintCredentialsEvenWithLegacyIdentitySettings(string? legacyValue)
    {
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["EnableAgent365Exporter"] = "true",
            ["Agent365Observability:BlueprintClientId"] = Blueprint,
            ["Agent365Observability:BlueprintClientSecret"] = "test-only-secret",
            ["Agent365Observability:UseManagedIdentity"] = "false",
            ["Agent365Observability:AgentId"] = legacyValue,
            ["Agent365Observability:TenantId"] = legacyValue
        }).Build();
        using var provider = ObservabilityAppTokenFactory.CreateIfEnabled(configuration);
        Assert.NotNull(provider);
    }

    [Fact]
    public void ManagedIdentityStartupNeedsNoRuntimeIdentityOrSecret()
    {
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["EnableAgent365Exporter"] = "true",
            ["Agent365Observability:BlueprintClientId"] = Blueprint,
            ["Agent365Observability:UseManagedIdentity"] = "true"
        }).Build();
        using var provider = ObservabilityAppTokenFactory.CreateIfEnabled(configuration);
        Assert.NotNull(provider);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RuntimePairsHaveIsolatedTokensAndConcurrentRefreshes(bool differentTenant)
    {
        var secondAgent = differentTenant ? Agent : OtherAgent;
        var secondTenant = differentTenant ? OtherTenant : Tenant;
        using var handler = new RuntimeTokenHandler();
        using var provider = CreateProvider(handler);
        var tokens = await Task.WhenAll(Enumerable.Range(0, 10).Select(index =>
            provider.ResolveAsync(index % 2 == 0 ? Agent : secondAgent, index % 2 == 0 ? Tenant : secondTenant)));
        Assert.All(tokens.Where((_, index) => index % 2 == 0), token => Assert.Equal(tokens[0], token));
        Assert.All(tokens.Where((_, index) => index % 2 != 0), token => Assert.Equal(tokens[1], token));
        Assert.NotEqual(tokens[0], tokens[1]);
        Assert.Equal(4, handler.Requests.Count);
        foreach (var (requestTenant, form) in handler.Requests)
        {
            Assert.Equal("client_credentials", form["grant_type"]);
            if (form.TryGetValue("fmi_path", out var runtimeAgent))
            {
                Assert.Equal(Blueprint, form["client_id"]);
                Assert.Equal(ObservabilityAppTokenProvider.ExchangeScope, form["scope"]);
                Assert.Contains((runtimeAgent, requestTenant), new[] { (Agent, Tenant), (secondAgent, secondTenant) });
            }
            else
            {
                Assert.Equal(ObservabilityAppTokenProvider.ObservabilityScope, form["scope"]);
                Assert.Contains((form["client_id"], requestTenant), new[] { (Agent, Tenant), (secondAgent, secondTenant) });
                Assert.DoesNotContain("client_secret", form.Keys);
            }
        }
        Assert.Equal(tokens[1], await provider.ResolveAsync(secondAgent.ToUpperInvariant(), secondTenant.ToUpperInvariant()));
        Assert.Equal(4, handler.Requests.Count);
    }

    [Fact]
    public async Task FailedRefreshCannotReuseStaleTokenOrInvalidateAnotherPair()
    {
        var clock = new TestClock();
        using var handler = new RuntimeTokenHandler(clock);
        using var provider = CreateProvider(handler, clock);
        var original = await provider.ResolveAsync(Agent, Tenant);
        clock.Advance(TimeSpan.FromSeconds(120));
        var other = await provider.ResolveAsync(OtherAgent, Tenant);
        clock.Advance(TimeSpan.FromSeconds(3425));
        handler.FailAgent = Agent;
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() => provider.ResolveAsync(Agent, Tenant));
        Assert.Null(error.InnerException);
        Assert.DoesNotContain("test-only-secret", error.ToString());
        Assert.Equal(other, await provider.ResolveAsync(OtherAgent, Tenant));
        Assert.Equal(5, handler.Requests.Count);
        handler.FailAgent = null;
        Assert.NotEqual(original, await provider.ResolveAsync(Agent, Tenant));
        Assert.Equal(7, handler.Requests.Count);
    }

    [Theory]
    [InlineData("appid", OtherAgent)]
    [InlineData("tid", OtherTenant)]
    [InlineData("scp", "")]
    public async Task InvalidTokenCannotPoisonCacheOrPreventLaterRefresh(string claim, string value)
    {
        using var handler = new RuntimeTokenHandler { ClaimOverride = (claim, value) };
        using var provider = CreateProvider(handler);
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() => provider.ResolveAsync(Agent, Tenant));
        Assert.Null(error.InnerException);
        handler.ClaimOverride = null;
        Assert.NotNull(await provider.ResolveAsync(Agent, Tenant));
        Assert.Equal(4, handler.Requests.Count);
    }

    [Fact]
    public async Task SlowAgentRefreshDoesNotBlockAnotherRuntimePair()
    {
        using var handler = new RuntimeTokenHandler { BlockedAgent = Agent };
        using var provider = CreateProvider(handler);
        var blocked = provider.ResolveAsync(Agent, Tenant);
        try
        {
            await handler.BlockStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
            Assert.NotNull(await provider.ResolveAsync(OtherAgent, OtherTenant).WaitAsync(TimeSpan.FromSeconds(5)));
            Assert.False(blocked.IsCompleted);
        }
        finally
        {
            handler.ReleaseBlock.TrySetResult();
            await blocked;
        }
    }

    private static ObservabilityAppTokenProvider CreateProvider(RuntimeTokenHandler handler, TimeProvider? clock = null) =>
        new(new ObservabilityAppTokenOptions(Blueprint, "test-only-secret"), new HttpClient(handler), clock);

    private sealed class TestClock : TimeProvider
    {
        private DateTimeOffset _now = DateTimeOffset.UtcNow;
        public override DateTimeOffset GetUtcNow() => _now;
        public void Advance(TimeSpan amount) => _now += amount;
    }

    private sealed class RuntimeTokenHandler(TimeProvider? clock = null) : HttpMessageHandler
    {
        public List<(string TenantId, Dictionary<string, string> Form)> Requests { get; } = [];
        public string? FailAgent { get; set; }
        public (string Name, string Value)? ClaimOverride { get; set; }
        public string? BlockedAgent { get; set; }
        public TaskCompletionSource BlockStarted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource ReleaseBlock { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var body = await request.Content!.ReadAsStringAsync(cancellationToken);
            var form = body.Split('&').Select(pair => pair.Split('=', 2))
                .ToDictionary(pair => WebUtility.UrlDecode(pair[0]), pair => WebUtility.UrlDecode(pair[1]));
            var tenant = request.RequestUri!.Segments[1].TrimEnd('/');
            lock (Requests)
            {
                Requests.Add((tenant, form));
            }
            var blueprintExchange = form.TryGetValue("fmi_path", out var agent);
            agent ??= form["client_id"];
            if (blueprintExchange && agent == BlockedAgent)
            {
                BlockStarted.TrySetResult();
                await ReleaseBlock.Task.WaitAsync(cancellationToken);
            }
            await Task.Yield();
            if (agent == FailAgent)
            {
                return new HttpResponseMessage(HttpStatusCode.Forbidden);
            }
            var claims = new Dictionary<string, object>
            {
                ["appid"] = agent,
                ["tid"] = tenant,
                ["aud"] = ObservabilityAppTokenProvider.ObservabilityResource,
                ["idtyp"] = "app",
                ["exp"] = (clock ?? TimeProvider.System).GetUtcNow().AddHours(1).ToUnixTimeSeconds()
            };
            if (ClaimOverride is { } claim)
            {
                claims[claim.Name] = claim.Value;
            }
            var payload = Convert.ToBase64String(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(claims)))
                .TrimEnd('=').Replace('+', '-').Replace('/', '_');
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(JsonSerializer.Serialize(new
                {
                    access_token = blueprintExchange ? "blueprint-assertion" : $"header.{payload}.signature",
                    token_type = "Bearer",
                    expires_in = 3600
                }))
            };
        }
    }
}
