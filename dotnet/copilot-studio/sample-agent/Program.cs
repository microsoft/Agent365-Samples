// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

using Agent365CopilotStudioSampleAgent;
using Agent365CopilotStudioSampleAgent.Agent;
using Agent365CopilotStudioSampleAgent.telemetry;
using Microsoft.Agents.A365.Observability.Hosting.Caching;
using Microsoft.Agents.Builder;
using Microsoft.Agents.Core;
using Microsoft.Agents.Hosting.AspNetCore;
using Microsoft.Agents.Storage;
using Microsoft.Agents.Storage.Transcript;
using Microsoft.OpenTelemetry;
using System.Reflection;

var builder = WebApplication.CreateBuilder(args);

// Setup OpenTelemetry
builder.ConfigureOpenTelemetry();

builder.Configuration.AddUserSecrets(Assembly.GetExecutingAssembly());
builder.Services.AddControllers();
builder.Services.AddHttpClient("WebClient", client => client.Timeout = TimeSpan.FromSeconds(600));
builder.Services.AddHttpContextAccessor();
builder.Logging.AddConsole();

// **********  Configure A365 Services **********
// OBO path: MyAgent registers a per-turn token generator on this cache, and the exporter
// resolves it back out per (agentId, tenantId) when it POSTs spans.
var agenticTokenCache = new AgenticTokenCache();
builder.Services.AddSingleton<IExporterTokenCache<AgenticTokenStruct>>(agenticTokenCache);

builder.UseMicrosoftOpenTelemetry(o =>
{
    // Set Agent365Observability:ConsoleExporter=true to also print spans to stdout in Production.
    var consoleSpans = builder.Configuration.GetValue(
        "Agent365Observability:ConsoleExporter",
        builder.Environment.IsDevelopment());

    o.Exporters = consoleSpans
        ? ExportTarget.Agent365 | ExportTarget.Console
        : ExportTarget.Agent365;

    // ConfigureOpenTelemetry() already registers these; enabling them here duplicates spans.
    o.Instrumentation.EnableAspNetCoreInstrumentation = false;
    o.Instrumentation.EnableHttpClientInstrumentation = false;

    o.Agent365.TokenResolver = (agentId, tenantId) =>
        agenticTokenCache.GetObservabilityToken(agentId, tenantId);
});
// **********  END Configure A365 Services **********

// Add AspNet token validation
builder.Services.AddAgentAspNetAuthentication(builder.Configuration);

// Register IStorage. For development, MemoryStorage is suitable.
builder.Services.AddSingleton<IStorage, MemoryStorage>();

// Add AgentApplicationOptions from config.
builder.AddAgentApplicationOptions();

// Add the agent (which is transient)
builder.AddAgent<MyAgent>();

// Uncomment to add transcript logging middleware (Development/Playground only — logs full conversation content to disk)
// if (builder.Environment.IsDevelopment() || builder.Environment.EnvironmentName == "Playground")
// {
//     builder.Services.AddSingleton<Microsoft.Agents.Builder.IMiddleware[]>([new TranscriptLoggerMiddleware(new FileTranscriptLogger())]);
// }

var app = builder.Build();

if (app.Environment.IsDevelopment())
{
    app.UseDeveloperExceptionPage();
}

app.UseRouting();
app.UseAuthentication();
app.UseAuthorization();

// Map the /api/messages endpoint to the AgentApplication
var messagesEndpoint = app.MapPost("/api/messages", async (HttpRequest request, HttpResponse response, IAgentHttpAdapter adapter, IAgent agent, CancellationToken cancellationToken) =>
{
    await AgentMetrics.InvokeObservedHttpOperation("agent.process_message", async () =>
    {
        await adapter.ProcessAsync(request, response, agent, cancellationToken);
    }).ConfigureAwait(false);
});

if (app.Configuration.GetValue("TokenValidation:Enabled", true))
{
    messagesEndpoint.RequireAuthorization();
}

// Health check endpoint
app.MapGet("/api/health", () => Results.Ok(new { status = "healthy", timestamp = DateTime.UtcNow }));

if (app.Environment.IsDevelopment() || app.Environment.EnvironmentName == "Playground")
{
    app.MapGet("/", () => "Copilot Studio Sample Agent");
    app.MapControllers().AllowAnonymous();
    app.Urls.Add($"http://localhost:3978");
}
else
{
    app.MapControllers();
}

app.Run();
