// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

using OpenTelemetry.Metrics;
using OpenTelemetry.Resources;
using OpenTelemetry.Trace;

namespace Agent365CopilotStudioSampleAgent.telemetry
{
    public static class AgentOTELExtensions
    {
        public static TBuilder ConfigureCopilotStudioTelemetry<TBuilder>(this TBuilder builder) where TBuilder : IHostApplicationBuilder
        {
            builder.Services.AddOpenTelemetry()
                .ConfigureResource(resource => resource
                    .AddService("A365.CopilotStudio", serviceVersion: "1.0.0")
                    .AddAttributes(new Dictionary<string, object>
                    {
                        ["deployment.environment"] = builder.Environment.EnvironmentName,
                        ["service.namespace"] = "Microsoft.Agents"
                    }))
                .WithMetrics(metrics => metrics.AddMeter(AgentMetrics.SourceName))
                .WithTracing(tracing => tracing.AddSource(AgentMetrics.SourceName));

            return builder;
        }
    }
}
