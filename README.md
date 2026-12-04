# Better Group for Jellyfin

Replaces Jellyfin's built-in SyncPlay with a deterministic, zero-thrash Watch Party & Group Player for Jellyfin **10.11.x** (`.NET 9`).

## Why Better Group?

| Built-in SyncPlay Issue | Better Group Solution |
|---|---|
| Hard seeks on small drift restart FFmpeg and cause infinite HLS buffering loops | **3-tier elastic sync:** smooth `0.93x–1.08x` pitch-preserved `playbackRate` slewing (`±25 ms` to `5 s`), in-buffer MSE fast seeks, and debounced Epoch barrier seeks |
| `<video>.currentTime` diverges from `PositionTicks` on transcodes | **Non-invasive stream offset calibrator** reads `StartTimeTicks` and `/Sessions/Playing/Progress` ticks |
| Client clock skew & `pause`/`play` echo storms | **NTP-style min-RTT clock sync** over WebSockets (with automatic SSE fallback) + monotonic room Epochs |
| One flaky viewer deadlocks the group | **Bounded Preparing barriers (`8 s`)** and **per-viewer stall grace (`5 s`) + `120 s` cooldown** |
| Everyone can accidentally ruin group playback | **Strict Host-only authority** (playback, scrubbing, episode skips, Skip Intro) — Viewers pause **only for themselves** (`DetachedLocal`) and cannot drag/seek |
| No shareable invite flow | **One-click `/BetterGroup/Join/{code}` links** with OpenGraph previews and `sessionStorage` survival across Jellyfin login |

## Features

- **Drop-In SyncPlay Replacement:** Strips `"syncPlay/plugin"` from `/web/config.json` in memory (`ReplaceDefaultSyncPlay = true`) and mounts Better Group in the header and VideoOSD. Uncheck in **Dashboard → Plugins → Better Group** anytime to restore native SyncPlay.
- **Host-Only Controls:** Server-enforced RBAC (`403 Forbidden` for non-hosts) + 3-layer client lock (CSS pointer lock, keyboard hotkey capture, `<video>` seek revert) so Viewers cannot scrub, skip episodes, or trigger group pauses.
- **Viewer Local Pause:** Pressing Spacebar / Pause as a Viewer pauses only your own video without affecting anyone else; pressing Play immediately re-syncs you to live.
- **Synchronized Skip Intro & Episode Queue:** Auto-queues subsequent TV episodes and gives the Host a **"Skip Intro (Group)"** button powered by Jellyfin 10.11 `MediaSegments` (with chapter fallback).
- **Optional TV / Native App Bridge:** Participants can mirror room playback to their Android TV, Apple TV, Swiftfin, or Kodi session via `ISessionManager`.

## Install (from the Jellyfin dashboard)

1. **Dashboard → Plugins → Repositories (⚙) → +** and add:
   - Name: `Better Group`
   - URL: `https://raw.githubusercontent.com/PandowLIVE/jellyfin-better-group/main/manifest.json`
2. **Dashboard → Plugins → Catalog** → *Better Group* → **Install**, then restart Jellyfin.
3. Hard-refresh the web client (`Ctrl/Cmd+Shift+R`).

Updates show up in the dashboard automatically when a new version is released.

### Manual install

1. Build locally or download `Jellyfin.Plugin.BetterGroup.dll` from [Releases](https://github.com/PandowLIVE/jellyfin-better-group/releases).
2. Copy `Jellyfin.Plugin.BetterGroup.dll` to `<jellyfin config>/plugins/BetterGroup_1.0.0.0/` and restart Jellyfin.
3. Hard-refresh the web client (`Ctrl/Cmd+Shift+R`).

## Build & Test

```powershell
dotnet test Jellyfin.Plugin.BetterGroup.Tests/Jellyfin.Plugin.BetterGroup.Tests.csproj -c Release
node --test tests/sync-engine.test.mjs
dotnet publish Jellyfin.Plugin.BetterGroup/Jellyfin.Plugin.BetterGroup.csproj -c Release -o dist
```
