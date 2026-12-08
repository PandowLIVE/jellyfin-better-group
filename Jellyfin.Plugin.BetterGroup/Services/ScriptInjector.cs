using System;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.Loader;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Common.Configuration;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.BetterGroup.Services;

/// <summary>Payload passed by the File Transformation plugin to our callback.</summary>
public class TransformPayload
{
    [JsonPropertyName("contents")]
    public string? Contents { get; set; }
}

/// <summary>
/// Makes jellyfin-web load <c>/BetterGroup/client.js</c>.
/// Preferred: the "File Transformation" plugin (in-memory, survives Jellyfin updates, works with read-only web dirs).
/// Fallback: write a script tag into jellyfin-web's index.html.
/// </summary>
public sealed class ScriptInjector : IHostedService
{
    private static readonly string PluginVersion = typeof(ScriptInjector).Assembly.GetName().Version?.ToString() ?? "1";
    // Relative to /web/index.html, so it works with any configured base URL and busts CDN caches on upgrade.
    private static readonly string ScriptTag = $"<script plugin=\"BetterGroup\" defer src=\"../BetterGroup/client.js?v={PluginVersion}\"></script>";
    private static readonly Regex ExistingTag = new("<script plugin=\"BetterGroup\"[^>]*></script>", RegexOptions.Compiled);
    private static readonly Guid TransformationId = Guid.Parse("6c9a2e45-3d18-4e92-b571-8f2a4c6019d3");

    private readonly IApplicationPaths _paths;
    private readonly ILogger<ScriptInjector> _logger;

    public ScriptInjector(IApplicationPaths paths, ILogger<ScriptInjector> logger)
    {
        _paths = paths;
        _logger = logger;
    }

    public Task StartAsync(CancellationToken cancellationToken)
    {
        var config = Plugin.Instance?.Configuration;
        if (config is { InjectClientScript: false })
        {
            RemoveFromIndexHtml(_paths.WebPath, _logger);
            _logger.LogInformation("Better Group: script injection disabled; load /BetterGroup/client.js manually");
            return Task.CompletedTask;
        }

        if (TryRegisterFileTransformation())
        {
            RemoveFromIndexHtml(_paths.WebPath, _logger);
            _logger.LogInformation("Better Group: client script registered through the File Transformation plugin");
            return Task.CompletedTask;
        }

        PatchIndexHtml();
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    /// <summary>Callback invoked by the File Transformation plugin for index.html.</summary>
    public static string TransformIndex(TransformPayload payload) => Inject(payload.Contents ?? string.Empty);

    public static void RemoveFromIndexHtml(string? webPath, ILogger? logger)
    {
        try
        {
            var index = string.IsNullOrEmpty(webPath) ? null : Path.Combine(webPath, "index.html");
            if (index is null || !File.Exists(index))
            {
                return;
            }

            var html = File.ReadAllText(index);
            if (!ExistingTag.IsMatch(html))
            {
                return;
            }

            File.WriteAllText(index, ExistingTag.Replace(html, string.Empty));
        }
        catch (Exception ex)
        {
            logger?.LogDebug(ex, "Better Group: could not clean index.html");
        }
    }

    public static string Inject(string html)
    {
        html = ExistingTag.Replace(html, string.Empty);
        var bodyEnd = html.LastIndexOf("</body>", StringComparison.OrdinalIgnoreCase);
        return bodyEnd < 0 ? html + ScriptTag : html.Insert(bodyEnd, ScriptTag);
    }

    private bool TryRegisterFileTransformation()
    {
        try
        {
            var ftAssembly = AssemblyLoadContext.All
                .SelectMany(c => c.Assemblies)
                .FirstOrDefault(a => a.FullName?.Contains(".FileTransformation", StringComparison.Ordinal) ?? false);
            var pluginInterface = ftAssembly?.GetType("Jellyfin.Plugin.FileTransformation.PluginInterface");
            var register = pluginInterface?.GetMethod("RegisterTransformation", BindingFlags.Public | BindingFlags.Static);
            if (register is null)
            {
                return false;
            }

            var jObjectType = register.GetParameters().FirstOrDefault()?.ParameterType;
            var parse = jObjectType?.GetMethod("Parse", BindingFlags.Public | BindingFlags.Static, new[] { typeof(string) });
            if (parse is null)
            {
                return false;
            }

            var json = JsonSerializer.Serialize(new
            {
                id = TransformationId.ToString(),
                fileNamePattern = "index.html$",
                callbackAssembly = GetType().Assembly.FullName,
                callbackClass = typeof(ScriptInjector).FullName,
                callbackMethod = nameof(TransformIndex)
            });

            register.Invoke(null, new[] { parse.Invoke(null, new object[] { json }) });
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Better Group: File Transformation plugin found but registration failed; falling back to index.html patching");
            return false;
        }
    }

    private void PatchIndexHtml()
    {
        var webPath = _paths.WebPath;
        var index = string.IsNullOrEmpty(webPath) ? null : Path.Combine(webPath, "index.html");
        if (index is null || !File.Exists(index))
        {
            _logger.LogWarning("Better Group: jellyfin-web index.html not found at {Path}; UI integration unavailable", index);
            return;
        }

        try
        {
            var html = File.ReadAllText(index);
            var patched = Inject(html);
            if (!string.Equals(html, patched, StringComparison.Ordinal))
            {
                File.WriteAllText(index, patched);
            }

            _logger.LogInformation("Better Group: client script injected into {Path}", index);
        }
        catch (Exception ex) when (ex is UnauthorizedAccessException or IOException)
        {
            _logger.LogError(
                "Better Group: cannot write {Path} ({Message}). Install the 'File Transformation' plugin, or make the web folder writable.",
                index,
                ex.Message);
        }
    }
}
