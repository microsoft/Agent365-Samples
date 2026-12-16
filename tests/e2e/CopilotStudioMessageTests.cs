// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

using System.Reflection;
using Agent365CopilotStudioSampleAgent.Agent;
using Agent365CopilotStudioSampleAgent.Client;
using Microsoft.Agents.Builder;
using Microsoft.Agents.Builder.App;
using Microsoft.Agents.Builder.State;
using Microsoft.Agents.Core.Models;
using Microsoft.Agents.Storage;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using Xunit;
using AgentActivity = Microsoft.Agents.Core.Models.Activity;

namespace Agent365.E2E.Tests;

public class CopilotStudioMessageTests
{
    [Fact]
    public async Task ChatFailureDoesNotExposeExceptionDetailsInReplyOrLogs()
    {
        const string diagnostic = "private-token-and-endpoint-diagnostic";
        var client = new FakeClient(new InvalidOperationException(diagnostic));
        var logger = new RecordingLogger();
        using var context = Context();
        var adapter = (CopilotStudioEmailTests.AdapterProxy)(object)context.Adapter;
        await new TestAgent(client, logger).HandleMessageAsync(context);
        Assert.True(client.Invoked);
        var reply = adapter.Sent.Last(activity => activity.Type == ActivityTypes.Message).Text;
        Assert.Contains("Unable to process your message", reply);
        Assert.DoesNotContain(diagnostic, string.Join("\n", adapter.Sent.Select(activity => activity.Text)));
        Assert.DoesNotContain(diagnostic, string.Join("\n", logger.Messages));
        Assert.Contains(logger.Messages, entry => entry.Contains(nameof(InvalidOperationException)));
    }

    [Fact]
    public async Task NonAgenticMessageDoesNotInvokeCopilotStudio()
    {
        var client = new FakeClient();
        using var context = Context();
        await new TestAgent(client, new RecordingLogger()).OnTurnAsync(context, CancellationToken.None);
        Assert.False(client.Invoked);
        Assert.Empty(((CopilotStudioEmailTests.AdapterProxy)(object)context.Adapter).Sent);
    }

    private static TurnContext Context()
    {
        var adapter = DispatchProxy.Create<IChannelAdapter, CopilotStudioEmailTests.AdapterProxy>();
        return new TurnContext(adapter, new AgentActivity
        {
            Type = ActivityTypes.Message,
            Text = "question",
            ChannelId = "msteams",
            From = new ChannelAccount("caller"),
            Recipient = new ChannelAccount("agent"),
            Conversation = new ConversationAccount { Id = "conversation" }
        });
    }

    private sealed class TestAgent(ICopilotStudioAgentClient client, ILogger<MyAgent> logger) : MyAgent(
        new AgentApplicationOptions(new MemoryStorage()), new ConfigurationBuilder().Build(),
        new HttpContextAccessor(), new UnusedHttpFactory(), logger)
    {
        public Task HandleMessageAsync(ITurnContext context) =>
            OnMessageAsync(context, new TurnState(new MemoryStorage()), CancellationToken.None);

        protected override Task<ICopilotStudioAgentClient> CreateCopilotStudioClientAsync(
            ITurnContext context, ITurnState state, string authHandlerName) => Task.FromResult(client);
    }

    private sealed class UnusedHttpFactory : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => throw new InvalidOperationException("Unexpected HTTP call.");
    }

    private sealed class FakeClient(Exception? error = null) : ICopilotStudioAgentClient
    {
        public bool Invoked { get; private set; }

        public Task<string> InvokeAgentAsync(string message)
        {
            Invoked = true;
            return error is null ? Task.FromResult("reply") : Task.FromException<string>(error);
        }
    }

    private sealed class RecordingLogger : ILogger<MyAgent>
    {
        public List<string> Messages { get; } = [];
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter) => Messages.Add(formatter(state, exception) + exception);
    }
}
