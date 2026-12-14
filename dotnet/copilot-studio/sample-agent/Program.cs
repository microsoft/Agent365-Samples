// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

using Agent365CopilotStudioSampleAgent;
using Agent365CopilotStudioSampleAgent.Agent;
using Agent365CopilotStudioSampleAgent.telemetry;
using Agent365CopilotStudioSampleAgent.Observability;
using Microsoft.Agents.Builder;
using Microsoft.Agents.Core;
using Microsoft.Agents.Hosting.AspNetCore;
using Microsoft.Agents.Storage;
using Microsoft.Agents.Storage.Transcript;
using Microsoft.OpenTelemetry;
using System.Reflection;

var builder = WebApplication.CreateBuilder(args);

builder.Configuration.AddUserSecrets(Assembly.GetExecutingAssembly());
using var observabilityTokens = ObservabilityAppTokenFactory.CreateIfEnabled(builder.Configuration);
builder.ConfigureCopilotStudioTelemetry();
builder.Services.AddControllers();
builder.Services.AddHttpClient("WebClient", client => client.Timeout = TimeSpan.FromSeconds(600));
builder.Services.AddHttpContextAccessor();
builder.Logging.AddConsole();

// **********  Configure A365 Services **********
builder.UseMicrosoftOpenTelemetry(o =>
{
    o.Exporters = observabilityTokens is not null ? ExportTarget.Agent365 : (ExportTarget)0;
    if (builder.Environment.IsDevelopment() || builder.Environment.EnvironmentName == "Playground")
    {
        o.Exporters |= ExportTarget.Console;
    }

    if (observabilityTokens is not null)
    {
        o.Agent365.UseS2SEndpoint = true;
        o.Agent365.TokenResolver = observabilityTokens.ResolveAsync;
    }

    o.Instrumentation.EnableAspNetCoreInstrumentation = true;
    o.Instrumentation.EnableHttpClientInstrumentation = true;
    o.Instrumentation.EnableAzureSdkInstrumentation = true;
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
    await adapter.ProcessAsync(request, response, agent, cancellationToken);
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
