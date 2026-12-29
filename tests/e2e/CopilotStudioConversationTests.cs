// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

using System.Reflection;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using Agent365CopilotStudioSampleAgent.Client;
using Microsoft.Agents.Builder;
using Microsoft.Agents.Builder.State;
using Microsoft.Agents.Core.Models;
using Microsoft.Agents.CopilotStudio.Client.Interfaces;
using Microsoft.Agents.CopilotStudio.Client;
using Microsoft.Agents.Storage;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;
using AgentActivity = Microsoft.Agents.Core.Models.Activity;

namespace Agent365.E2E.Tests;

public class CopilotStudioConversationTests
{
    [Fact]
    public async Task HeaderOnlyInitializationUsesSdkSessionAndPersistsConversationFromReply()
    {
        var storage = new MemoryStorage();
        using var context = Context("upstream");
        var state = new TurnState(storage);
        await state.LoadStateAsync(context);
        using var handler = new HeaderOnlyConversationHandler();
        var sdk = new CopilotClient(
            new ConnectionSettings
            {
                DirectConnectUrl = "https://example.environment.api.powerplatform.com/copilotstudio/dataverse-backed/authenticated/bots/test/conversations?api-version=2022-03-01-preview"
            },
            new MockHttpFactory(handler),
            _ => Task.FromResult("mock-token"),
            NullLogger.Instance,
            "WebClient");
        var client = new CopilotStudioAgentClient(sdk, NullLogger.Instance, state, "user");
        Assert.Equal("reply", await client.InvokeAgentAsync("first question"));
        Assert.Equal(2, handler.Requests.Count);
        Assert.Contains("/conversations/header-only-session", handler.Requests[1].AbsolutePath);
        await state.SaveStateAsync(context);

        var nextState = new TurnState(storage);
        await nextState.LoadStateAsync(context);
        var nextSdk = Sdk(out var next);
        await new CopilotStudioAgentClient(nextSdk, NullLogger.Instance, nextState, "user").InvokeAgentAsync("follow up");
        Assert.Equal(0, next.Starts);
        Assert.Equal("header-only-session", Assert.Single(next.Questions).ConversationId);
    }

    [Fact]
    public async Task FreshTurnClientResumesPersistedConversationWithoutStartingAgain()
    {
        var storage = new MemoryStorage();
        using var context = Context("upstream");
        var state = new TurnState(storage);
        await state.LoadStateAsync(context);
        var firstSdk = Sdk(out var first);
        var firstClient = new CopilotStudioAgentClient(firstSdk, NullLogger.Instance, state, "user");
        Assert.Equal("reply", await firstClient.InvokeAgentAsync("first question"));
        Assert.Equal(1, first.Starts);
        await state.SaveStateAsync(context);

        var nextState = new TurnState(storage);
        await nextState.LoadStateAsync(context);
        var secondSdk = Sdk(out var second);
        var secondClient = new CopilotStudioAgentClient(secondSdk, NullLogger.Instance, nextState, "user");
        Assert.Equal("reply", await secondClient.InvokeAgentAsync("follow up"));
        Assert.Equal(0, second.Starts);
        Assert.Equal(first.ConversationId, Assert.Single(second.Questions).ConversationId);
        Assert.Equal("follow up", second.Questions[0].Message);
    }

    [Fact]
    public async Task DifferentUpstreamConversationStartsItsOwnDownstreamSession()
    {
        var storage = new MemoryStorage();
        using var firstContext = Context("first-upstream");
        var firstState = new TurnState(storage);
        await firstState.LoadStateAsync(firstContext);
        var firstSdk = Sdk(out var first);
        await new CopilotStudioAgentClient(firstSdk, NullLogger.Instance, firstState, "user").InvokeAgentAsync("first");
        await firstState.SaveStateAsync(firstContext);

        using var secondContext = Context("other-upstream");
        var secondState = new TurnState(storage);
        await secondState.LoadStateAsync(secondContext);
        var secondSdk = Sdk(out var second);
        await new CopilotStudioAgentClient(secondSdk, NullLogger.Instance, secondState, "user").InvokeAgentAsync("second");
        Assert.Equal(1, second.Starts);
        Assert.NotEqual(first.ConversationId, second.ConversationId);
        Assert.Equal(second.ConversationId, Assert.Single(second.Questions).ConversationId);
    }

    [Fact]
    public async Task ConversationIdSurvivesAQuestionFailureAfterConversationStart()
    {
        var storage = new MemoryStorage();
        using var context = Context("upstream");
        var state = new TurnState(storage);
        await state.LoadStateAsync(context);
        var firstSdk = Sdk(out var first);
        first.FailQuestion = true;
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            new CopilotStudioAgentClient(firstSdk, NullLogger.Instance, state, "user").InvokeAgentAsync("first"));
        Assert.Equal(1, first.Starts);
        Assert.Single(first.Questions);
        await state.SaveStateAsync(context);

        var nextState = new TurnState(storage);
        await nextState.LoadStateAsync(context);
        var nextSdk = Sdk(out var next);
        await new CopilotStudioAgentClient(nextSdk, NullLogger.Instance, nextState, "user").InvokeAgentAsync("retry");
        Assert.Equal(0, next.Starts);
        Assert.Equal(first.ConversationId, Assert.Single(next.Questions).ConversationId);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RestoredConversationFailureRetriesOnlyOnce(bool replacementFails)
    {
        var storage = new MemoryStorage();
        using var context = Context("upstream");
        var state = new TurnState(storage);
        await state.LoadStateAsync(context);
        var originalSdk = Sdk(out var original);
        await new CopilotStudioAgentClient(originalSdk, NullLogger.Instance, state, "user").InvokeAgentAsync("first");
        var retrySdk = Sdk(out var retry);
        retry.FailuresRemaining = replacementFails ? 2 : 1;
        var client = new CopilotStudioAgentClient(retrySdk, NullLogger.Instance, state, "user");
        if (replacementFails)
        {
            await Assert.ThrowsAsync<InvalidOperationException>(() => client.InvokeAgentAsync("follow up"));
        }
        else
        {
            Assert.Equal("reply", await client.InvokeAgentAsync("follow up"));
        }
        Assert.Equal(1, retry.Starts);
        Assert.Equal(2, retry.Questions.Count);
        Assert.Equal(original.ConversationId, retry.Questions[0].ConversationId);
        Assert.Equal(retry.ConversationId, retry.Questions[1].ConversationId);
        await state.SaveStateAsync(context);
        var restored = new TurnState(storage);
        await restored.LoadStateAsync(context);
        var nextSdk = Sdk(out var next);
        await new CopilotStudioAgentClient(nextSdk, NullLogger.Instance, restored, "user").InvokeAgentAsync("next");
        Assert.Equal(0, next.Starts);
        Assert.Equal(retry.ConversationId, Assert.Single(next.Questions).ConversationId);
    }

    [Fact]
    public async Task GroupConversationKeepsSeparateSessionsForEachUser()
    {
        var storage = new MemoryStorage();
        using var context = Context("group");
        var state = new TurnState(storage);
        await state.LoadStateAsync(context);
        var firstSdk = Sdk(out var first);
        await new CopilotStudioAgentClient(firstSdk, NullLogger.Instance, state, "alice").InvokeAgentAsync("alice first");
        var secondSdk = Sdk(out var second);
        await new CopilotStudioAgentClient(secondSdk, NullLogger.Instance, state, "bob").InvokeAgentAsync("bob first");
        Assert.Equal(1, second.Starts);
        await state.SaveStateAsync(context);
        var restored = new TurnState(storage);
        await restored.LoadStateAsync(context);
        var followupSdk = Sdk(out var followup);
        await new CopilotStudioAgentClient(followupSdk, NullLogger.Instance, restored, "alice").InvokeAgentAsync("alice again");
        Assert.Equal(0, followup.Starts);
        Assert.Equal(first.ConversationId, Assert.Single(followup.Questions).ConversationId);
        Assert.NotEqual(second.ConversationId, followup.Questions[0].ConversationId);
    }

    [Fact]
    public async Task RestoredConversationCancellationDoesNotRetry()
    {
        var storage = new MemoryStorage();
        using var context = Context("upstream");
        var state = new TurnState(storage);
        await state.LoadStateAsync(context);
        await new CopilotStudioAgentClient(Sdk(out _), NullLogger.Instance, state, "user").InvokeAgentAsync("first");
        var sdk = Sdk(out var proxy);
        proxy.CancelQuestion = true;
        await Assert.ThrowsAsync<OperationCanceledException>(() =>
            new CopilotStudioAgentClient(sdk, NullLogger.Instance, state, "user").InvokeAgentAsync("follow up"));
        Assert.Equal(0, proxy.Starts);
        Assert.Single(proxy.Questions);
    }

    private static ICopilotClient Sdk(out CopilotProxy proxy)
    {
        var sdk = DispatchProxy.Create<ICopilotClient, CopilotProxy>();
        proxy = (CopilotProxy)(object)sdk;
        return sdk;
    }

    private static TurnContext Context(string conversationId)
    {
        var adapter = DispatchProxy.Create<IChannelAdapter, AdapterProxy>();
        return new TurnContext(adapter, new AgentActivity
        {
            Type = ActivityTypes.Message,
            ChannelId = "msteams",
            From = new ChannelAccount("user"),
            Recipient = new ChannelAccount("agent"),
            Conversation = new ConversationAccount { Id = conversationId }
        });
    }

    public class AdapterProxy : DispatchProxy
    {
        protected override object? Invoke(MethodInfo? method, object?[]? args) =>
            method?.Name == "get_Logger" ? NullLogger.Instance : throw new NotSupportedException(method?.Name);
    }

    private sealed class MockHttpFactory(HttpMessageHandler handler) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(handler, disposeHandler: false);
    }

    private sealed class HeaderOnlyConversationHandler : HttpMessageHandler
    {
        public List<Uri> Requests { get; } = [];

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Requests.Add(request.RequestUri!);
            var content = Requests.Count == 1
                ? ""
                : "event: activity\ndata: {\"type\":\"message\",\"text\":\"reply\",\"conversation\":{\"id\":\"header-only-session\"}}\n\n";
            var response = new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(content, Encoding.UTF8)
            };
            response.Content.Headers.ContentType = new MediaTypeHeaderValue("text/event-stream");
            response.Headers.Add("x-ms-conversationid", "header-only-session");
            return Task.FromResult(response);
        }
    }

    public class CopilotProxy : DispatchProxy
    {
        public string ConversationId { get; } = Guid.NewGuid().ToString();
        public int Starts { get; private set; }
        public bool FailQuestion { get; set; }
        public int FailuresRemaining { get; set; }
        public bool CancelQuestion { get; set; }
        public List<(string Message, string ConversationId)> Questions { get; } = [];

        protected override object? Invoke(MethodInfo? method, object?[]? args)
        {
            if (method?.Name == "StartConversationAsync")
            {
                Starts++;
                return Activities(new AgentActivity { Conversation = new ConversationAccount { Id = ConversationId } });
            }
            if (method?.Name == "AskQuestionAsync")
            {
                Questions.Add(((string)args![0]!, (string)args[1]!));
                if (CancelQuestion)
                {
                    throw new OperationCanceledException();
                }
                if (FailQuestion || FailuresRemaining-- > 0)
                {
                    throw new InvalidOperationException("Question failed.");
                }
                return Activities(new AgentActivity { Type = ActivityTypes.Message, Text = "reply" });
            }
            throw new NotSupportedException(method?.Name);
        }

        private static async IAsyncEnumerable<IActivity> Activities(IActivity activity)
        {
            await Task.CompletedTask;
            yield return activity;
        }
    }
}
