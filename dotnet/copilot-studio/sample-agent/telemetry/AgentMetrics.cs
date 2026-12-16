// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

using Microsoft.Agents.Builder;
using Microsoft.Agents.Core;
using System.Diagnostics;
using System.Diagnostics.Metrics;

namespace Agent365CopilotStudioSampleAgent.telemetry
{
    public static class AgentMetrics
    {
        public static readonly string SourceName = "A365.CopilotStudio";

        public static readonly ActivitySource ActivitySource = new(SourceName);

        private static readonly Meter Meter = new("A365.CopilotStudio", "1.0.0");

        public static readonly Counter<long> MessageProcessedCounter = Meter.CreateCounter<long>(
            "agent.messages.processed",
            "messages",
            "Number of messages processed by the agent");

        public static readonly Counter<long> RouteExecutedCounter = Meter.CreateCounter<long>(
            "agent.routes.executed",
            "routes",
            "Number of routes executed by the agent");

        public static readonly Histogram<double> MessageProcessingDuration = Meter.CreateHistogram<double>(
            "agent.message.processing.duration",
            "ms",
            "Duration of message processing in milliseconds");

        public static readonly Histogram<double> RouteExecutionDuration = Meter.CreateHistogram<double>(
            "agent.route.execution.duration",
            "ms",
            "Duration of route execution in milliseconds");

        public static readonly UpDownCounter<long> ActiveConversations = Meter.CreateUpDownCounter<long>(
            "agent.conversations.active",
            "conversations",
            "Number of active conversations");

        public static Activity? InitializeMessageHandlingActivity(string handlerName, ITurnContext context)
        {
            var activity = ActivitySource.StartActivity(handlerName);
            activity?.SetTag("Activity.Type", context.Activity.Type.ToString());
            activity?.SetTag("Agent.IsAgentic", context.IsAgenticRequest());
            activity?.SetTag("Caller.Id", context.Activity.From?.Id);
            activity?.SetTag("Conversation.Id", context.Activity.Conversation?.Id);
            activity?.SetTag("Channel.Id", context.Activity.ChannelId?.ToString());
            activity?.SetTag("Message.Text.Length", context.Activity.Text?.Length ?? 0);

            // Attribute names MAC Activity reads; the tags above are kept for local dashboards.
            activity?.SetTag("gen_ai.conversation.id", context.Activity.Conversation?.Id);
            activity?.SetTag("microsoft.session.id", context.Activity.Conversation?.Id);
            activity?.SetTag("microsoft.channel.name", ResolveChannelName(context.Activity.ChannelId));
            activity?.SetTag("user.id", context.Activity.From?.AadObjectId ?? context.Activity.From?.Id);

            activity?.AddEvent(new ActivityEvent("Message.Processed", DateTimeOffset.UtcNow, new()
            {
                ["Agent.IsAgentic"] = context.IsAgenticRequest(),
                ["Caller.Id"] = context.Activity.From?.Id,
                ["Channel.Id"] = context.Activity.ChannelId?.ToString(),
                ["Message.Id"] = context.Activity.Id,
                ["Message.Text.Length"] = context.Activity.Text?.Length ?? 0
            }));
            return activity;
        }

        private static string ResolveChannelName(string? channelId)
            => string.IsNullOrEmpty(channelId) ? "web" : channelId;

        public static void FinalizeMessageHandlingActivity(Activity? activity, ITurnContext context, long duration, bool success)
        {
            MessageProcessingDuration.Record(duration,
                    new("Conversation.Id", context.Activity.Conversation?.Id ?? "unknown"),
                    new("Channel.Id", context.Activity.ChannelId?.ToString() ?? "unknown"));

            RouteExecutedCounter.Add(1,
                new("Route.Type", "message_handler"),
                new("Conversation.Id", context.Activity.Conversation?.Id ?? "unknown"));

            if (success)
            {
                activity?.SetStatus(ActivityStatusCode.Ok);
            }
            else
            {
                activity?.SetStatus(ActivityStatusCode.Error);
            }
            activity?.Stop();
            activity?.Dispose();
        }

        public static async Task InvokeObservedHttpOperation(string operationName, Func<Task> func)
        {
            using var activity = ActivitySource.StartActivity(operationName);
            try
            {
                await func();
                activity?.SetStatus(ActivityStatusCode.Ok);
            }
            catch (Exception ex)
            {
                activity?.SetStatus(ActivityStatusCode.Error, ex.Message);
                activity?.AddEvent(new ActivityEvent("exception", DateTimeOffset.UtcNow, new()
                {
                    ["exception.type"] = ex.GetType().FullName,
                    ["exception.message"] = ex.Message,
                    ["exception.stacktrace"] = ex.StackTrace
                }));
                throw;
            }
        }

        public static async Task InvokeObservedAgentOperation(string operationName, ITurnContext context, Func<Task> func, bool createActivity = true)
        {
            MessageProcessedCounter.Add(1);
            var activity = createActivity ? InitializeMessageHandlingActivity(operationName, context) : null;
            var routeStopwatch = Stopwatch.StartNew();
            bool success = false;
            try
            {
                await func();
                success = true;
            }
            catch (Exception ex)
            {
                activity?.SetStatus(ActivityStatusCode.Error, ex.Message);
                activity?.AddEvent(new ActivityEvent("exception", DateTimeOffset.UtcNow, new()
                {
                    ["exception.type"] = ex.GetType().FullName,
                    ["exception.message"] = ex.Message,
                    ["exception.stacktrace"] = ex.StackTrace
                }));
                throw;
            }
            finally
            {
                routeStopwatch.Stop();
                FinalizeMessageHandlingActivity(activity, context, routeStopwatch.ElapsedMilliseconds, success);
            }
        }
    }
}
