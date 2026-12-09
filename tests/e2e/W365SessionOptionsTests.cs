// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

using System.Text.Json;
using W365ComputerUseSample.ComputerUse;
using Xunit;

namespace Agent365.E2E.Tests;

public sealed class W365SessionOptionsTests
{
    [Theory]
    [InlineData(null)]
    [InlineData("local")]
    [InlineData("human")]
    [InlineData("agentic")]
    public void IdleTimeoutIsForwardedUnchangedWithOrWithoutKind(string? kind)
    {
        using var json = JsonDocument.Parse("""{"idleTimeoutMinutes":90}""");
        var options = W365SessionOptions.FromChat(kind, json.RootElement);

        Assert.True(options.HasExplicitOptions);
        var arguments = options.CreateStartArguments();
        Assert.Equal(kind != null, arguments.ContainsKey("sessionKind"));
        if (kind != null) Assert.Equal(kind, arguments["sessionKind"]);
        var properties = Assert.IsType<Dictionary<string, object?>>(arguments["sessionProperties"]);
        Assert.Single(properties);
        Assert.Equal(90, Assert.IsType<int>(properties["idleTimeoutMinutes"]));
    }

    [Theory]
    [InlineData(1)]
    [InlineData(1441)]
    [InlineData(int.MaxValue)]
    public void IdleTimeoutHasNoBusinessUpperLimit(int minutes)
    {
        using var json = JsonDocument.Parse($"{{\"idleTimeoutMinutes\":{minutes}}}");
        var options = W365SessionOptions.FromChat(null, json.RootElement);
        var properties = Assert.IsType<Dictionary<string, object?>>(options.CreateStartArguments()["sessionProperties"]);

        Assert.Equal(minutes, Assert.IsType<int>(properties["idleTimeoutMinutes"]));
    }

    [Theory]
    [InlineData("null")]
    [InlineData("{}")]
    [InlineData("""{"browserMode":"legacy"}""")]
    public void OmittedIdleTimeoutPreservesExistingArguments(string propertiesJson)
    {
        using var json = JsonDocument.Parse(propertiesJson);
        var options = W365SessionOptions.FromChat(null, json.RootElement);
        var arguments = options.CreateStartArguments();

        if (propertiesJson == """{"browserMode":"legacy"}""")
        {
            var properties = Assert.IsType<Dictionary<string, object?>>(arguments["sessionProperties"]);
            Assert.Single(properties);
            Assert.Equal("legacy", properties["browserMode"]);
        }
        else
        {
            Assert.False(options.HasExplicitOptions);
            Assert.Empty(arguments);
        }
    }

    [Theory]
    [InlineData("0")]
    [InlineData("-1")]
    [InlineData("1.5")]
    [InlineData("\"30\"")]
    [InlineData("null")]
    [InlineData("true")]
    [InlineData("[]")]
    [InlineData("{}")]
    [InlineData("2147483648")]
    [InlineData("-2147483649")]
    public void InvalidIdleTimeoutIsRejectedBeforeStartup(string value)
    {
        using var json = JsonDocument.Parse($"{{\"idleTimeoutMinutes\":{value}}}");

        Assert.Throws<InvalidOperationException>(() => W365SessionOptions.FromChat(null, json.RootElement));
    }

    [Fact]
    public void IdleTimeoutCombinesWithOtherOptionsAndRemainsPartOfSessionIdentity()
    {
        using var json = JsonDocument.Parse("""{"idleTimeoutMinutes":90,"poolId":"assigned-pool","mcpProtocolVersion":"2.0","browserMode":"chromium","displayWidth":1600,"displayHeight":900}""");
        var options = W365SessionOptions.FromChat("human", json.RootElement);
        var arguments = options.CreateStartArguments();
        var properties = Assert.IsType<Dictionary<string, object?>>(arguments["sessionProperties"]);

        Assert.Equal(6, properties.Count);
        Assert.Equal("assigned-pool", properties["poolId"]);
        Assert.Equal("2.0", properties["mcpProtocolVersion"]);
        Assert.Equal("chromium", properties["browserMode"]);
        Assert.Equal(1600, properties["displayWidth"]);
        Assert.Equal(900, properties["displayHeight"]);
        Assert.Equal(90, properties["idleTimeoutMinutes"]);
        Assert.NotEqual(options, options with { IdleTimeoutMinutes = 30 });
    }

    [Theory]
    [InlineData(0)]
    [InlineData(-1)]
    public void DirectOptionsRejectNonPositiveTimeout(int minutes)
    {
        var options = new W365SessionOptions(IdleTimeoutMinutes: minutes);

        Assert.Throws<InvalidOperationException>(() => options.CreateStartArguments());
    }

    [Fact]
    public void DuplicateIdleTimeoutIsRejected()
    {
        using var json = JsonDocument.Parse("""{"idleTimeoutMinutes":30,"idleTimeoutMinutes":90}""");

        Assert.Throws<InvalidOperationException>(() => W365SessionOptions.FromChat(null, json.RootElement));
    }
}
