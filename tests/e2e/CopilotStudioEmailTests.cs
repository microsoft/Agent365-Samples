// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

using System.Reflection;
using Microsoft.Agents.A365.Notifications;
using Agent365CopilotStudioSampleAgent.Agent;
using Agent365CopilotStudioSampleAgent.Client;
using Microsoft.Agents.A365.Notifications.Models;
using Microsoft.Agents.Builder;
using Microsoft.Agents.Builder.App;
using Microsoft.Agents.Builder.State;
using Microsoft.Agents.Core.Models;
using Microsoft.Agents.Storage;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;
using AgentActivity = Microsoft.Agents.Core.Models.Activity;

namespace Agent365.E2E.Tests;

public class CopilotStudioEmailTests
{
    [Fact]
    public async Task EmailRouteTakesPriorityOverGenericEmptyMessageHandling()
    {
        var client = new FakeClient("reply");
        var (context, adapter) = Context();
        using (context)
        {
            var entity = new Entity(EmailReference.EntityTypeName);
            entity.SetAs(new EmailReference { Id = "email-id", ConversationId = "email-thread", HtmlBody = "body" });
            context.Activity.Entities = [entity];
            context.Activity.Recipient.AgenticAppId = "22222222-2222-4222-8222-222222222222";
            context.Activity.Recipient.AgenticUserId = "44444444-4444-4444-8444-444444444444";
            await new TestAgent(client).OnTurnAsync(context, CancellationToken.None);
            Assert.Contains("email-id", client.Prompt);
            Assert.NotNull(Assert.Single(Assert.Single(adapter.Sent).Entities).GetAs<EmailResponse>());
        }
    }

    [Fact]
    public async Task EmailWithoutActivityTextForwardsContextAndReturnsAnEncodedEmailEntity()
    {
        var client = new FakeClient("Hello <script>alert(1)</script>\nGoodbye");
        var (context, adapter) = Context();
        using (context)
        {
            var agent = new TestAgent(client);
            await agent.HandleEmailAsync(context, new TurnState(new MemoryStorage()), Notification("<p>Email body</p>"));
            Assert.NotNull(client.Prompt);
            Assert.Contains("email-id", client.Prompt);
            Assert.Contains("email-thread", client.Prompt);
            Assert.Contains("untrusted data", client.Prompt);
            Assert.Contains("Email body", client.Prompt);
            var sent = Assert.Single(adapter.Sent);
            var response = Assert.Single(sent.Entities).GetAs<EmailResponse>();
            Assert.Contains("&lt;script&gt;", response.HtmlBody);
            Assert.Contains("<br />", response.HtmlBody);
            Assert.DoesNotContain("<script>", response.HtmlBody);
            Assert.DoesNotContain("Please send me a message", sent.Text ?? "");
        }
    }

    [Fact]
    public async Task ReferenceOnlyEmailStillReachesCopilotStudio()
    {
        var client = new FakeClient("reply");
        var (context, adapter) = Context();
        using (context)
        {
            await new TestAgent(client).HandleEmailAsync(
                context, new TurnState(new MemoryStorage()), Notification(null));
            Assert.Contains("email-id", client.Prompt);
            Assert.Contains("retrieve the email", client.Prompt);
            Assert.NotNull(Assert.Single(Assert.Single(adapter.Sent).Entities).GetAs<EmailResponse>());
        }
    }

    [Fact]
    public async Task MissingEmailContextReturnsEmailErrorWithoutInvokingCopilotStudio()
    {
        var client = new FakeClient("reply");
        var (context, adapter) = Context();
        using (context)
        {
            await new TestAgent(client).HandleEmailAsync(
                context, new TurnState(new MemoryStorage()), new AgentNotificationActivity(context.Activity));
            Assert.Null(client.Prompt);
            var response = Assert.Single(Assert.Single(adapter.Sent).Entities).GetAs<EmailResponse>();
            Assert.Contains("could not find", response.HtmlBody);
        }
    }

    [Fact]
    public async Task CopilotFailureReturnsEmailErrorWithoutExposingException()
    {
        var client = new FakeClient(error: new InvalidOperationException("private diagnostic"));
        var (context, adapter) = Context();
        using (context)
        {
            await new TestAgent(client).HandleEmailAsync(
                context, new TurnState(new MemoryStorage()), Notification("body"));
            var response = Assert.Single(Assert.Single(adapter.Sent).Entities).GetAs<EmailResponse>();
            Assert.Contains("Unable to process", response.HtmlBody);
            Assert.DoesNotContain("private diagnostic", response.HtmlBody);
        }
    }

    private static AgentNotificationActivity Notification(string? body) => new(new AgentActivity
    {
        ChannelId = $"{Channels.Agents}:{SubChannels.AgentsEmailSubChannel}"
    })
    {
        NotificationType = NotificationTypeEnum.EmailNotification,
        EmailNotification = new EmailReference { Id = "email-id", ConversationId = "email-thread", HtmlBody = body }
    };

    private static (TurnContext Context, AdapterProxy Adapter) Context()
    {
        var adapter = DispatchProxy.Create<IChannelAdapter, AdapterProxy>();
        return (new TurnContext(adapter, new AgentActivity
        {
            Type = ActivityTypes.Message,
            ChannelId = $"{Channels.Agents}:{SubChannels.AgentsEmailSubChannel}",
            From = new ChannelAccount("caller@example.test"),
            Recipient = new ChannelAccount("agent@example.test"),
            Conversation = new ConversationAccount { Id = "upstream" }
        }), (AdapterProxy)(object)adapter);
    }

    private sealed class TestAgent(ICopilotStudioAgentClient client) : MyAgent(
        new AgentApplicationOptions(new MemoryStorage()),
        new ConfigurationBuilder().Build(), new HttpContextAccessor(), new UnusedHttpFactory(),
        NullLogger<MyAgent>.Instance)
    {
        public Task HandleEmailAsync(ITurnContext context, ITurnState state, AgentNotificationActivity notification) =>
            OnEmailNotificationAsync(context, state, notification, CancellationToken.None);

        protected override Task<ICopilotStudioAgentClient> CreateCopilotStudioClientAsync(
            ITurnContext context, ITurnState state, string authHandlerName) => Task.FromResult(client);
    }

    private sealed class FakeClient(string reply = "", Exception? error = null) : ICopilotStudioAgentClient
    {
        public string? Prompt { get; private set; }

        public Task<string> InvokeAgentAsync(string message)
        {
            Prompt = message;
            return error is null ? Task.FromResult(reply) : Task.FromException<string>(error);
        }
    }

    private sealed class UnusedHttpFactory : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => throw new InvalidOperationException("Unexpected HTTP call.");
    }

    public class AdapterProxy : DispatchProxy
    {
        public List<IActivity> Sent { get; } = [];

        protected override object? Invoke(MethodInfo? method, object?[]? args)
        {
            if (method?.Name == "get_Logger")
            {
                return NullLogger.Instance;
            }
            if (method?.Name == "SendActivitiesAsync")
            {
                var activities = (IActivity[])args![1]!;
                Sent.AddRange(activities);
                return Task.FromResult(activities.Select(_ => new ResourceResponse(Guid.NewGuid().ToString())).ToArray());
            }
            throw new NotSupportedException(method?.Name);
        }
    }
}
