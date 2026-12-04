using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;

namespace Jellyfin.Plugin.BetterGroup.Services;

/// <summary>
/// Adjusts jellyfin-web's index.html and config.json in memory as they are served (survives Jellyfin updates):
/// 1) Injects Better Group's script tag into index.html.
/// 2) Removes "syncPlay/plugin" from config.json's plugins array when ReplaceDefaultSyncPlay is enabled.
/// 3) Adds a "Watch Party" entry to config.json's menuLinks when EnableNavigationEntry is enabled.
/// </summary>
public sealed class IndexHtmlStartupFilter : IStartupFilter
{
    internal const string MenuUrl = "#/bettergroup";

    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next)
    {
        return app =>
        {
            app.Use(InjectAsync);
            next(app);
        };
    }

    private static bool IsConfigRequest(PathString path) =>
        (path.Value ?? string.Empty).EndsWith("/web/config.json", StringComparison.OrdinalIgnoreCase);

    private static bool IsIndexRequest(PathString path)
    {
        var p = path.Value ?? string.Empty;
        return p.EndsWith("/web/index.html", StringComparison.OrdinalIgnoreCase)
            || p.EndsWith("/web/", StringComparison.OrdinalIgnoreCase)
            || p.EndsWith("/web", StringComparison.OrdinalIgnoreCase);
    }

    private static async Task InjectAsync(HttpContext context, Func<Task> next)
    {
        var config = Plugin.Instance?.Configuration;
        var injectScript = config?.InjectClientScript ?? true;
        var replaceSyncPlay = config?.ReplaceDefaultSyncPlay ?? true;
        var addMenuLink = config?.EnableNavigationEntry ?? true;

        var isIndex = IsIndexRequest(context.Request.Path);
        var isConfig = !isIndex && IsConfigRequest(context.Request.Path);

        if (!HttpMethods.IsGet(context.Request.Method)
            || !(isIndex || isConfig)
            || !injectScript
            || (isConfig && !replaceSyncPlay && !addMenuLink))
        {
            await next().ConfigureAwait(false);
            return;
        }

        // Request uncompressed fresh response so we can rewrite cleanly.
        context.Request.Headers.Remove("Accept-Encoding");
        context.Request.Headers.Remove("If-None-Match");
        context.Request.Headers.Remove("If-Modified-Since");

        var original = context.Response.Body;
        await using var buffer = new MemoryStream();
        context.Response.Body = buffer;
        try
        {
            await next().ConfigureAwait(false);
        }
        finally
        {
            context.Response.Body = original;
        }

        var contentType = context.Response.ContentType ?? string.Empty;
        var expected = isIndex ? "text/html" : "json";
        string? rewritten = null;
        if (context.Response.StatusCode == StatusCodes.Status200OK
            && contentType.Contains(expected, StringComparison.OrdinalIgnoreCase))
        {
            var text = Encoding.UTF8.GetString(buffer.ToArray());
            rewritten = isIndex
                ? ScriptInjector.Inject(text)
                : RewriteConfigJson(text, replaceSyncPlay, addMenuLink);
        }

        if (rewritten is not null)
        {
            var bytes = Encoding.UTF8.GetBytes(rewritten);
            context.Response.Headers.Remove("ETag");
            context.Response.Headers.Remove("Last-Modified");
            context.Response.Headers.CacheControl = "no-cache";
            context.Response.ContentLength = bytes.Length;
            await original.WriteAsync(bytes).ConfigureAwait(false);
            return;
        }

        buffer.Position = 0;
        await buffer.CopyToAsync(original).ConfigureAwait(false);
    }

    /// <summary>
    /// Rewrites jellyfin-web's config.json in memory:
    /// strips built-in SyncPlay ("syncPlay/plugin" / "syncplay") when <paramref name="replaceSyncPlay"/> is true,
    /// and adds the "Watch Party" menu link when <paramref name="addMenuLink"/> is true.
    /// </summary>
    internal static string? RewriteConfigJson(string json, bool replaceSyncPlay, bool addMenuLink)
    {
        try
        {
            if (JsonNode.Parse(json) is not JsonObject root)
            {
                return null;
            }

            var modified = false;

            if (replaceSyncPlay && root["plugins"] is JsonArray plugins)
            {
                for (var i = plugins.Count - 1; i >= 0; i--)
                {
                    if (plugins[i] is JsonValue val && val.TryGetValue<string>(out var pluginName))
                    {
                        if (string.Equals(pluginName, "syncPlay/plugin", StringComparison.OrdinalIgnoreCase)
                            || string.Equals(pluginName, "syncplay", StringComparison.OrdinalIgnoreCase))
                        {
                            plugins.RemoveAt(i);
                            modified = true;
                        }
                    }
                }
            }

            if (addMenuLink)
            {
                if (root["menuLinks"] is not JsonArray links)
                {
                    links = new JsonArray();
                    root["menuLinks"] = links;
                    modified = true;
                }

                var exists = links.OfType<JsonObject>()
                    .Any(l => string.Equals(l["url"]?.GetValue<string>(), MenuUrl, StringComparison.OrdinalIgnoreCase));
                if (!exists)
                {
                    links.Add(new JsonObject
                    {
                        ["name"] = "Watch Party",
                        ["icon"] = "groups",
                        ["url"] = MenuUrl
                    });
                    modified = true;
                }
            }

            return modified ? root.ToJsonString(new JsonSerializerOptions { WriteIndented = true }) : null;
        }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException)
        {
            return null;
        }
    }
}
