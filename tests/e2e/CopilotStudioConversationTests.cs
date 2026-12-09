// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

using System.Reflection;
using Agent365CopilotStudioSampleAgent.Client;
using Microsoft.Agents.Builder;
using Microsoft.Agents.Builder.State;
using Microsoft.Agents.Core.Models;
using Microsoft.Agents.CopilotStudio.Client.Interfaces;
using Microsoft.Agents.Storage;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;
using AgentActivity = Microsoft.Agents.Core.Models.Activity;

namespace Agent365.E2E.Tests;

public class CopilotStudioConversationTests
{
    [Fact]
    public async Task FreshTurnClientResumesPersistedConversationWithoutStartingAgain()
    {
        var storage = new MemoryStorage();
        using var context = Context("upstream");
        var state = new TurnState(storage);
        await state.LoadStateAsync(context);
        var firstSdk = Sdk(out var first);
        var firstClient = new CopilotStudioAgentClient(firstSdk, NullLogger.Instance, state);
        Assert.Equal("reply", await firstClient.InvokeAgentAsync("first question"));
        Assert.Equal(1, first.Starts);
        await state.SaveStateAsync(context);

        var nextState = new TurnState(storage);
        await nextState.LoadStateAsync(context);
        var secondSdk = Sdk(out var second);
        var secondClient = new CopilotStudioAgentClient(secondSdk, NullLogger.Instance, nextState);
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
        await new CopilotStudioAgentClient(firstSdk, NullLogger.Instance, firstState).InvokeAgentAsync("first");
        await firstState.SaveStateAsync(firstContext);

        using var secondContext = Context("other-upstream");
        var secondState = new TurnState(storage);
        await secondState.LoadStateAsync(secondContext);
        var secondSdk = Sdk(out var second);
        await new CopilotStudioAgentClient(secondSdk, NullLogger.Instance, secondState).InvokeAgentAsync("second");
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
            new CopilotStudioAgentClient(firstSdk, NullLogger.Instance, state).InvokeAgentAsync("first"));
        await state.SaveStateAsync(context);

        var nextState = new TurnState(storage);
        await nextState.LoadStateAsync(context);
        var nextSdk = Sdk(out var next);
        await new CopilotStudioAgentClient(nextSdk, NullLogger.Instance, nextState).InvokeAgentAsync("retry");
        Assert.Equal(0, next.Starts);
        Assert.Equal(first.ConversationId, Assert.Single(next.Questions).ConversationId);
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

    public class CopilotProxy : DispatchProxy
    {
        public string ConversationId { get; } = Guid.NewGuid().ToString();
        public int Starts { get; private set; }
        public bool FailQuestion { get; set; }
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
                if (FailQuestion)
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
