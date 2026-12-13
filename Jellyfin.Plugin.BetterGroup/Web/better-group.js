/*
 * Better Group — Jellyfin synchronized Watch Party & Group Player client.
 * Replaces built-in SyncPlay with NTP clock sync, 3-tier elastic playbackRate slewing,
 * HLS transcode offset calibration, shareable invite lobbies, and strict host-only control.
 */
(function (rootScope) {
    'use strict';

    // ------------------------------------------------------------------ pure sync core (shared with Node tests)

    const SETTLE_DELAY_MS = 4000;
    const DRIFT_DWELL_MS = 2500;
    const ENTER_SLEW_MS = 120;
    const EXIT_SLEW_MS = 80;
    const RATE_UPDATE_INTERVAL_MS = 2000;
    const SEEK_DRIFT_THRESHOLD_MS = 15000;
    const SEEK_DWELL_MS = 3000;
    const ANY_SEEK_COOLDOWN_MS = 12000;
    const EMA_ALPHA = 0.25;
    const MIN_RATE = 0.965;
    const MAX_RATE = 1.035;
    const DEADBAND_MS = ENTER_SLEW_MS;
    const HARD_SEEK_COOLDOWN_MS = ANY_SEEK_COOLDOWN_MS;
    const BUFFER_MARGIN_SEC = 0.35;

    function nowMonoMs() {
        if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
            const origin = typeof performance.timeOrigin === 'number' ? performance.timeOrigin : Date.now();
            return origin + performance.now();
        }
        return Date.now();
    }

    class ClockSync {
        constructor(maxSamples = 8) {
            this.maxSamples = maxSamples;
            this.samples = [];
            this.offsetMs = 0;
            this.bestRttMs = 0;
        }

        recordSample(t0, t1, t2, t3) {
            const rtt = Math.max(0, (t3 - t0) - (t2 - t1));
            const offset = ((t1 - t0) + (t2 - t3)) / 2;
            this.samples.push({ rtt, offset });
            if (this.samples.length > this.maxSamples) {
                this.samples.shift();
            }
            let best = this.samples[0];
            for (let i = 1; i < this.samples.length; i++) {
                if (this.samples[i].rtt < best.rtt) best = this.samples[i];
            }
            this.offsetMs = best.offset;
            this.bestRttMs = Math.round(best.rtt);
            return { rtt, offset: this.offsetMs };
        }

        serverNow(localMs = nowMonoMs()) {
            return localMs + this.offsetMs;
        }
    }

    class MediaClock {
        constructor() {
            this.itemId = null;
            this.playMethod = 'DirectPlay';
            this.offsetMs = 0;
            this.hlsHintStartMs = 0;
            this.calibratedFromTicks = false;
            this.lastCalibratedAtMs = 0;
        }

        reset(itemId = null) {
            this.itemId = itemId;
            this.playMethod = 'DirectPlay';
            this.offsetMs = 0;
            this.hlsHintStartMs = 0;
            this.calibratedFromTicks = false;
            this.lastCalibratedAtMs = 0;
        }

        calibrateFromTicks(positionTicks, videoCurrentTimeSec, playMethod, itemId, isStablePlaying = true) {
            if (typeof positionTicks !== 'number' || !Number.isFinite(positionTicks)) return;
            if (itemId && this.itemId && itemId !== this.itemId) {
                this.reset(itemId);
            } else if (itemId && !this.itemId) {
                this.itemId = itemId;
            }
            if (playMethod) this.playMethod = playMethod;

            // Avoid corrupting calibrated offset while paused or mid-buffer
            if (!isStablePlaying && this.calibratedFromTicks) return;

            const mediaMs = positionTicks / 10000;
            const videoMs = (Number.isFinite(videoCurrentTimeSec) ? videoCurrentTimeSec : 0) * 1000;
            const candidate = mediaMs - videoMs;

            if (this.playMethod === 'DirectPlay' && Math.abs(candidate) < 80 && !this.hlsHintStartMs) {
                this.offsetMs = 0;
            } else if (this.calibratedFromTicks && Math.abs(candidate - this.offsetMs) < 300) {
                this.offsetMs = 0.3 * candidate + 0.7 * this.offsetMs;
            } else {
                this.offsetMs = candidate;
            }
            this.calibratedFromTicks = true;
            this.lastCalibratedAtMs = nowMonoMs();
        }

        calibrateFromHlsUrl(url, itemId) {
            if (!url || typeof url !== 'string') return;
            const m = /[?&]StartTimeTicks=(\d+)/i.exec(url);
            if (!m) return;
            const ticks = Number(m[1]);
            if (!Number.isFinite(ticks)) return;
            if (itemId && itemId !== this.itemId) this.reset(itemId);
            this.playMethod = 'Transcode';
            this.hlsHintStartMs = ticks / 10000;
            this.lastCalibratedAtMs = nowMonoMs();
        }

        effectiveOffsetMs(video) {
            if (this.calibratedFromTicks) return this.offsetMs;
            if (this.hlsHintStartMs > 0 && video && Number.isFinite(video.currentTime)) {
                // Distinguish PTS-reset HLS (video.currentTime near 0) from -copyts HLS (video.currentTime already near StartTimeTicks)
                return (video.currentTime * 1000) < (this.hlsHintStartMs * 0.5) ? this.hlsHintStartMs : 0;
            }
            return this.offsetMs;
        }

        getMediaTimeMs(video) {
            const t = video && Number.isFinite(video.currentTime) ? video.currentTime * 1000 : 0;
            return Math.max(0, t + this.effectiveOffsetMs(video));
        }

        toVideoTimeSec(mediaMs, video = null) {
            return Math.max(0, (mediaMs - this.effectiveOffsetMs(video)) / 1000);
        }
    }

    function computeGentlePlaybackRate(emaDriftMs, currentRate = 1.0, softCeilingMs = SEEK_DRIFT_THRESHOLD_MS) {
        const abs = Math.abs(emaDriftMs);
        if (currentRate === 1.0 && abs <= ENTER_SLEW_MS) return 1.0;
        if (currentRate !== 1.0 && abs <= EXIT_SLEW_MS) return 1.0;
        if (abs > softCeilingMs) return null;
        const sign = emaDriftMs >= 0 ? 1 : -1;
        let rate;
        if (abs <= 1000) rate = 1.0 + sign * 0.01;
        else if (abs <= 3000) rate = 1.0 + sign * 0.02;
        else rate = 1.0 + sign * 0.035;
        return Math.round(rate * 1000) / 1000;
    }

    function computePlaybackRate(driftMs, maxSlewMs = SEEK_DRIFT_THRESHOLD_MS) {
        return computeGentlePlaybackRate(driftMs, 1.0, maxSlewMs);
    }

    class SmoothSyncTracker {
        constructor() {
            this.settleUntilMs = 0;
            this.emaDriftMs = null;
            this.driftAboveEnterSinceMs = null;
            this.driftAboveSeekSinceMs = null;
            this.lastRateUpdateAtMs = -Infinity;
            this.lastSeekAtMs = -Infinity;
            this.currentRate = 1.0;
        }

        enterSettle(localNowMs, durationMs = SETTLE_DELAY_MS) {
            this.settleUntilMs = Math.max(this.settleUntilMs, localNowMs + Math.max(0, durationMs));
            this.emaDriftMs = null;
            this.driftAboveEnterSinceMs = null;
            this.driftAboveSeekSinceMs = null;
            this.currentRate = 1.0;
        }

        recordSeek(localNowMs, settleDurationMs = SETTLE_DELAY_MS) {
            this.lastSeekAtMs = localNowMs;
            this.settleUntilMs = localNowMs + Math.max(0, settleDurationMs);
            this.emaDriftMs = null;
            this.driftAboveEnterSinceMs = null;
            this.driftAboveSeekSinceMs = null;
            this.currentRate = 1.0;
        }

        evaluate({
            rawDriftMs,
            localNowMs,
            softCeilingMs = SEEK_DRIFT_THRESHOLD_MS,
            settleDelayMs = SETTLE_DELAY_MS,
            isBuffered = false,
        }) {
            if (localNowMs < this.settleUntilMs) {
                this.currentRate = 1.0;
                return { action: 'hold', rate: 1.0, emaDriftMs: rawDriftMs, settling: true };
            }

            this.emaDriftMs = this.emaDriftMs === null
                ? rawDriftMs
                : (EMA_ALPHA * rawDriftMs + (1 - EMA_ALPHA) * this.emaDriftMs);

            const absEma = Math.abs(this.emaDriftMs);
            if (absEma > ENTER_SLEW_MS) {
                if (this.driftAboveEnterSinceMs === null) this.driftAboveEnterSinceMs = localNowMs;
            } else if (absEma <= EXIT_SLEW_MS) {
                this.driftAboveEnterSinceMs = null;
            }

            if (absEma > softCeilingMs) {
                if (this.driftAboveSeekSinceMs === null) this.driftAboveSeekSinceMs = localNowMs;
            } else {
                this.driftAboveSeekSinceMs = null;
            }

            // Last-resort catch-up seek only when drift exceeds softCeilingMs continuously for >= SEEK_DWELL_MS
            if (this.driftAboveSeekSinceMs !== null
                && (localNowMs - this.driftAboveSeekSinceMs >= SEEK_DWELL_MS)
                && (localNowMs - this.lastSeekAtMs >= ANY_SEEK_COOLDOWN_MS)) {
                const ema = this.emaDriftMs;
                this.recordSeek(localNowMs, settleDelayMs);
                return { action: isBuffered ? 'fastSeek' : 'hardSeek', rate: 1.0, emaDriftMs: ema, settling: false };
            }

            // Wait for sustained drift dwell before leaving 1.00x
            if (this.currentRate === 1.0) {
                if (this.driftAboveEnterSinceMs === null || (localNowMs - this.driftAboveEnterSinceMs < DRIFT_DWELL_MS)) {
                    return { action: 'hold', rate: 1.0, emaDriftMs: this.emaDriftMs, settling: false };
                }
            }

            let desired = computeGentlePlaybackRate(this.emaDriftMs, this.currentRate, softCeilingMs);
            if (desired === null) {
                desired = this.emaDriftMs >= 0 ? MAX_RATE : MIN_RATE;
            }

            if (desired !== this.currentRate) {
                const returningToNormal = desired === 1.0 && absEma <= EXIT_SLEW_MS;
                if (returningToNormal || (localNowMs - this.lastRateUpdateAtMs >= RATE_UPDATE_INTERVAL_MS)) {
                    this.currentRate = desired;
                    this.lastRateUpdateAtMs = localNowMs;
                }
            }

            return {
                action: this.currentRate === 1.0 ? 'hold' : 'slew',
                rate: this.currentRate,
                emaDriftMs: this.emaDriftMs,
                settling: false,
            };
        }
    }

    function isTimeBuffered(bufferedRanges, timeSec, headroomSec = BUFFER_MARGIN_SEC) {
        if (!bufferedRanges || typeof bufferedRanges.length !== 'number') return false;
        for (let i = 0; i < bufferedRanges.length; i++) {
            const start = typeof bufferedRanges.start === 'function' ? bufferedRanges.start(i) : bufferedRanges[i].start;
            const end = typeof bufferedRanges.end === 'function' ? bufferedRanges.end(i) : bufferedRanges[i].end;
            if (timeSec >= start + 0.05 && timeSec + headroomSec <= end) {
                return true;
            }
        }
        return false;
    }

    function computeTargetPositionMs(room, serverNowMs) {
        if (!room) return 0;
        if (room.state !== 'playing') return Math.max(0, room.anchorPositionMs || 0);
        const elapsed = Math.max(0, serverNowMs - (room.anchorServerTimeMs || 0));
        return Math.max(0, (room.anchorPositionMs || 0) + elapsed * (room.playbackSpeed || 1));
    }

    function chooseSyncAction(opts) {
        const {
            room,
            serverNowMs,
            mediaTimeMs,
            playMethod,
            softSyncCeilingMs = SEEK_DRIFT_THRESHOLD_MS,
            syncSettleDelayMs = SETTLE_DELAY_MS,
            bufferedRanges = null,
            toVideoTimeSec = (ms) => ms / 1000,
            lastHardSeekAtMs = 0,
            lastSeekAtMs = lastHardSeekAtMs,
            localNowMs = nowMonoMs(),
            detachedLocal = false,
            isPaused = true,
            isHost = false,
            hostScrubbing = false,
            hostGraceActive = false,
            tracker = null,
        } = opts;

        if (!room) {
            return { action: 'none', driftMs: 0 };
        }

        if (room.state === 'lobby') {
            if (!isHost && !isPaused) {
                return { action: 'pause', rate: 1.0, driftMs: 0 };
            }
            return { action: 'none', driftMs: 0 };
        }

        if (!room.currentItem) {
            return { action: 'none', driftMs: 0 };
        }

        if (isHost) {
            // Host is authoritative: never fight Host's local pause, play, or timeline scrubbing.
            if (hostScrubbing || hostGraceActive) {
                return { action: 'none', driftMs: 0 };
            }
            if (room.state === 'paused') {
                return { action: 'none', rate: 1.0, driftMs: 0 };
            }
            if (room.state === 'buffering') {
                return { action: isPaused ? 'none' : 'pause', rate: 1.0, driftMs: 0 };
            }
            if (room.state === 'playing') {
                if (room.anchorServerTimeMs > serverNowMs) {
                    const waitMs = Math.max(0, room.anchorServerTimeMs - serverNowMs);
                    return { action: 'scheduleStart', waitMs, targetMs: room.anchorPositionMs, targetVideoSec: toVideoTimeSec(room.anchorPositionMs), rate: 1.0, driftMs: 0 };
                }
                if (isPaused) {
                    return { action: 'none', rate: 1.0, driftMs: 0 };
                }
                const targetMs = computeTargetPositionMs(room, serverNowMs);
                const driftMs = targetMs - mediaTimeMs;
                if (Math.abs(driftMs) > 800) {
                    return { action: 'reanchorHost', targetMs: mediaTimeMs, rate: 1.0, driftMs: 0 };
                }
                return { action: 'none', rate: 1.0, driftMs: Math.round(driftMs) };
            }
            return { action: 'none', driftMs: 0 };
        }

        if (detachedLocal) {
            return { action: isPaused ? 'none' : 'pause', rate: 1.0, driftMs: 0 };
        }

        const targetMs = computeTargetPositionMs(room, serverNowMs);
        const targetVideoSec = toVideoTimeSec(targetMs);
        const driftMs = targetMs - mediaTimeMs;

        if (room.state === 'preparing' || room.state === 'paused' || room.state === 'buffering') {
            if (!isPaused) return { action: 'pause', targetMs, targetVideoSec, rate: 1.0, driftMs };
            const lastSeek = tracker ? tracker.lastSeekAtMs : lastSeekAtMs;
            if (Math.abs(driftMs) > 2000
                && (localNowMs - lastSeek >= ANY_SEEK_COOLDOWN_MS)
                && isTimeBuffered(bufferedRanges, targetVideoSec, 0.1)) {
                if (tracker) tracker.recordSeek(localNowMs, syncSettleDelayMs);
                return { action: 'fastSeek', targetMs, targetVideoSec, rate: 1.0, driftMs };
            }
            return { action: 'none', targetMs, targetVideoSec, rate: 1.0, driftMs };
        }

        // room.state === 'playing'
        if (room.anchorServerTimeMs > serverNowMs) {
            const waitMs = Math.max(0, room.anchorServerTimeMs - serverNowMs);
            return { action: 'scheduleStart', waitMs, targetMs: room.anchorPositionMs, targetVideoSec: toVideoTimeSec(room.anchorPositionMs), rate: 1.0, driftMs };
        }

        const buffered = isTimeBuffered(bufferedRanges, targetVideoSec, BUFFER_MARGIN_SEC);
        if (tracker) {
            const res = tracker.evaluate({
                rawDriftMs: driftMs,
                localNowMs,
                softCeilingMs: softSyncCeilingMs,
                settleDelayMs: syncSettleDelayMs,
                isBuffered: buffered,
            });
            if (res.action === 'fastSeek' || res.action === 'hardSeek') {
                return { action: res.action, targetMs, targetVideoSec, rate: 1.0, driftMs: res.emaDriftMs };
            }
            return {
                action: isPaused ? 'playAndSlew' : 'slew',
                rate: res.rate,
                targetMs,
                targetVideoSec,
                driftMs: res.emaDriftMs,
                settling: res.settling,
            };
        }

        // Stateless fallback (direct unit calls without SmoothSyncTracker)
        const rate = computeGentlePlaybackRate(driftMs, 1.0, softSyncCeilingMs);
        if (rate !== null) {
            return { action: isPaused ? 'playAndSlew' : 'slew', rate, targetMs, targetVideoSec, driftMs };
        }
        if (localNowMs - lastSeekAtMs >= ANY_SEEK_COOLDOWN_MS) {
            return { action: buffered ? 'fastSeek' : 'hardSeek', targetMs, targetVideoSec, rate: 1.0, driftMs };
        }
        return {
            action: isPaused ? 'playAndSlew' : 'slew',
            rate: driftMs > 0 ? MAX_RATE : MIN_RATE,
            targetMs,
            targetVideoSec,
            driftMs,
        };
    }

    const BLOCKED_VIEWER_KEYS = new Set([
        'ArrowLeft', 'ArrowRight', 'Home', 'End',
        'MediaTrackNext', 'MediaTrackPrevious', 'MediaFastForward', 'MediaRewind'
    ]);

    const VIEWER_PLAY_KEYS = new Set([' ', 'Spacebar', 'MediaPlay', 'MediaPlayPause']);

    function isEditableTarget(e) {
        const tag = e && e.target && e.target.tagName ? e.target.tagName.toUpperCase() : '';
        return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!(e && e.target && e.target.isContentEditable);
    }

    function isBlockedViewerSeekKey(e) {
        if (!e || isEditableTarget(e)) return false;
        const key = e.key || '';
        if (BLOCKED_VIEWER_KEYS.has(key)) return true;
        const lower = key.toLowerCase();
        if (lower === 'j' || lower === 'l') return true;
        if ((lower === 'n' || lower === 'p') && e.shiftKey) return true;
        if (/^[0-9]$/.test(key) && !e.ctrlKey && !e.metaKey && !e.altKey) return true;
        return false;
    }

    function isBlockedViewerPlayKey(e, roomState, detachedLocal = false) {
        if (!e || isEditableTarget(e)) return false;
        if (roomState === 'playing') return false;
        if (detachedLocal && roomState !== 'lobby') return false;
        const key = e.key || '';
        if (VIEWER_PLAY_KEYS.has(key)) return true;
        if (key.toLowerCase() === 'k' && !e.ctrlKey && !e.metaKey && !e.altKey) return true;
        return false;
    }

    function canStartOrJoinPlayback(room, isHostFlag) {
        if (!room || !room.currentItem) return false;
        if (isHostFlag) return true;
        return room.state !== 'lobby';
    }

    function canShowSkipIntro(room, isHostFlag) {
        if (!room) return true;
        return !!isHostFlag;
    }

    function isSkipSegmentFetchUrl(url) {
        if (!url || typeof url !== 'string') return false;
        return /\/MediaSegments\//i.test(url)
            || /\/Episode\/[^/?#]+\/(IntroSkipperSegments|IntroTimestamps)(\?|$)/i.test(url);
    }

    /**
     * Pure state controller governing Host vs Viewer input semantics so both browser DOM
     * and Node.js unit tests share exact behavior.
     */
    class ViewerController {
        constructor({ isHost, onRoomCommand, onLocalDetached, onRevertSeek }) {
            this.isHost = !!isHost;
            this.detachedLocal = false;
            this.onRoomCommand = onRoomCommand || (() => {});
            this.onLocalDetached = onLocalDetached || (() => {});
            this.onRevertSeek = onRevertSeek || (() => {});
        }

        setRole(isHost) {
            this.isHost = !!isHost;
            if (this.isHost && this.detachedLocal) {
                this.detachedLocal = false;
                this.onLocalDetached(false);
            }
        }

        handleUserPause(mediaTimeMs) {
            if (this.isHost) {
                this.onRoomCommand('pause', { positionMs: mediaTimeMs });
                return { scope: 'room', detachedLocal: false };
            }
            this.detachedLocal = true;
            this.onLocalDetached(true);
            return { scope: 'local', detachedLocal: true };
        }

        handleUserPlay(mediaTimeMs, roomState = 'playing') {
            if (this.isHost) {
                this.onRoomCommand(roomState === 'lobby' ? 'start' : 'play', { positionMs: mediaTimeMs });
                return { scope: 'room', detachedLocal: false };
            }
            if (roomState === 'lobby') {
                return { scope: 'blocked', detachedLocal: this.detachedLocal, reason: 'lobby' };
            }
            if (roomState !== 'playing') {
                if (this.detachedLocal) {
                    this.detachedLocal = false;
                    this.onLocalDetached(false);
                }
                return { scope: 'blocked', detachedLocal: false, reason: roomState };
            }
            if (this.detachedLocal) {
                this.detachedLocal = false;
                this.onLocalDetached(false);
            }
            return { scope: 'localResync', detachedLocal: false };
        }

        handleUserSeek(targetMediaMs, authoritativeMediaMs) {
            if (this.isHost) {
                this.onRoomCommand('seek', { positionMs: targetMediaMs });
                return { allowed: true, revertedToMs: null };
            }
            this.onRevertSeek(authoritativeMediaMs);
            return { allowed: false, revertedToMs: authoritativeMediaMs };
        }
    }

    rootScope.__betterGroupCore = {
        ClockSync,
        MediaClock,
        SmoothSyncTracker,
        computeGentlePlaybackRate,
        computePlaybackRate,
        isTimeBuffered,
        computeTargetPositionMs,
        chooseSyncAction,
        isBlockedViewerSeekKey,
        isBlockedViewerPlayKey,
        canStartOrJoinPlayback,
        canShowSkipIntro,
        isSkipSegmentFetchUrl,
        ViewerController,
        DEADBAND_MS,
        ENTER_SLEW_MS,
        EXIT_SLEW_MS,
        SETTLE_DELAY_MS,
        DRIFT_DWELL_MS,
        RATE_UPDATE_INTERVAL_MS,
        SEEK_DRIFT_THRESHOLD_MS,
        SEEK_DWELL_MS,
        ANY_SEEK_COOLDOWN_MS,
        MIN_RATE,
        MAX_RATE,
        HARD_SEEK_COOLDOWN_MS,
    };

    if (typeof window === 'undefined' || typeof document === 'undefined') {
        return;
    }

    // ------------------------------------------------------------------ browser app

    if (window.__betterGroup) return;
    window.__betterGroup = { version: '1.2.1', core: rootScope.__betterGroupCore };

    const ROUTE = 'bettergroup';
    const JOIN_STORAGE_KEY = 'bg_join';
    const DEVICE_STORAGE_KEY = 'bg_device_id';
    const SYNC_TICK_MS = 250;
    const TELEMETRY_TICK_MS = 1000;
    const UI_TICK_MS = 600;

    // ------------------------------------------------------------------ i18n

    const I18N = {
        en: {
            watchParty: 'Watch Party',
            watchTogether: 'Watch Together',
            queueInGroup: 'Queue in Group',
            joinParty: 'Join Watch Party',
            joinCodePlaceholder: 'Enter 6-letter room code…',
            createParty: 'Create Watch Party',
            pickMediaTitle: 'Pick something to watch',
            pickMediaEmpty: 'Open any movie or episode page and click "Watch Together", or start a room from Continue Watching below.',
            publicRooms: 'Active Watch Parties',
            noPublicRooms: 'No public watch parties right now.',
            copyInvite: 'Copy Invite Link',
            inviteCopied: 'Invite link copied!',
            startParty: 'Start Watch Party',
            readyAndJoin: 'Ready & Join Stream',
            waitingForHost: 'Waiting for host to start…',
            waitingForHostToStart: 'Waiting for the group host to start playback.',
            leaveParty: 'Leave',
            closeParty: 'End Party',
            host: 'Host',
            viewer: 'Viewer',
            participants: 'Participants ({n})',
            upNext: 'Up Next ({n})',
            noQueue: 'Queue is empty.',
            skipIntroGroup: 'Skip Intro (Group)',
            skipRecapGroup: 'Skip Recap (Group)',
            skipOutroGroup: 'Next Episode (Group)',
            pauseForMe: 'Pause for Me',
            resumeLive: 'Resume & Sync to Live',
            resyncNow: 'Re-sync',
            pausedLocally: 'Paused locally (only for you)',
            viewerLockHint: 'Only the host can seek or skip.',
            tvBridge: 'TV / App Bridge',
            noBridge: 'This browser only',
            makeHost: 'Make Host',
            kick: 'Remove',
            syncOk: 'Synced',
            syncSlewing: 'Adjusting',
            syncBuffering: 'Buffering',
            syncPreparing: 'Preparing',
            syncPaused: 'Paused',
            syncLobby: 'In Lobby',
            onlyHostError: 'Only the group host controls playback.',
            roomClosed: 'Watch party ended.',
            statusConnecting: 'Connecting…',
            statusSse: 'Connected (SSE)',
            statusWs: 'Connected',
            continueWatching: 'From Continue Watching & Latest',
            startPartySection: 'Start a Watch Party',
            searchLibraryPlaceholder: 'Search movies, series or episodes…',
            searchingLibrary: 'Searching library…',
            noSearchResults: 'No matching titles found in your library.',
            roomNotFound: 'Room “{code}” not found or ended.',
            enterRoomCode: 'Enter a room code.',
            refreshRooms: 'Refresh',
            loadingEpisode: 'Finding playable episode…',
            noPlayableEpisode: 'No playable episode found for this series.',
            joinAction: 'Join',
            playNow: 'Play now',
            remove: 'Remove',
            kickedNotice: 'Removed from Watch Party: {reason}',
            queuedNotice: 'Added to Watch Party queue',
            prevEp: 'Previous',
            nextEp: 'Next',
        },
        fr: {
            watchParty: 'Watch Party',
            watchTogether: 'Regarder ensemble',
            queueInGroup: 'Ajouter au groupe',
            joinParty: 'Rejoindre une Watch Party',
            joinCodePlaceholder: 'Code du salon (6 caractères)…',
            createParty: 'Créer un salon',
            pickMediaTitle: 'Choisir un média',
            pickMediaEmpty: 'Ouvrez la fiche d\'un film ou d\'un épisode et cliquez sur « Regarder ensemble ».',
            publicRooms: 'Watch Parties actives',
            noPublicRooms: 'Aucun salon public en cours.',
            copyInvite: 'Copier le lien d\'invitation',
            inviteCopied: 'Lien d\'invitation copié !',
            startParty: 'Lancer la lecture',
            readyAndJoin: 'Prêt · Rejoindre le flux',
            waitingForHost: 'En attente de l\'hôte…',
            waitingForHostToStart: 'En attente que l\'hôte lance la lecture.',
            leaveParty: 'Quitter',
            closeParty: 'Terminer',
            host: 'Hôte',
            viewer: 'Spectateur',
            participants: 'Participants ({n})',
            upNext: 'À suivre ({n})',
            noQueue: 'La file est vide.',
            skipIntroGroup: 'Passer l\'intro (Groupe)',
            skipRecapGroup: 'Passer le récap (Groupe)',
            skipOutroGroup: 'Épisode suivant (Groupe)',
            pauseForMe: 'Pause locale',
            resumeLive: 'Reprendre en direct',
            resyncNow: 'Resynchroniser',
            pausedLocally: 'En pause (pour vous uniquement)',
            viewerLockHint: 'Seul l\'hôte peut avancer ou reculer.',
            tvBridge: 'Passerelle TV / App',
            noBridge: 'Ce navigateur uniquement',
            makeHost: 'Nommer hôte',
            kick: 'Exclure',
            syncOk: 'Synchronisé',
            syncSlewing: 'Ajustement',
            syncBuffering: 'Mémoire tampon',
            syncPreparing: 'Préparation',
            syncPaused: 'En pause',
            syncLobby: 'Dans le salon',
            onlyHostError: 'Seul l\'hôte contrôle la lecture.',
            roomClosed: 'La Watch Party est terminée.',
            statusConnecting: 'Connexion…',
            statusSse: 'Connecté (SSE)',
            statusWs: 'Connecté',
            continueWatching: 'Reprendre la lecture & Nouveautés',
            startPartySection: 'Lancer une Watch Party',
            searchLibraryPlaceholder: 'Rechercher un film, une série ou un épisode…',
            searchingLibrary: 'Recherche dans la bibliothèque…',
            noSearchResults: 'Aucun titre correspondant dans votre bibliothèque.',
            roomNotFound: 'Salon « {code} » introuvable ou terminé.',
            enterRoomCode: 'Saisissez un code de salon.',
            refreshRooms: 'Actualiser',
            loadingEpisode: 'Recherche d\'un épisode…',
            noPlayableEpisode: 'Aucun épisode disponible pour cette série.',
            joinAction: 'Rejoindre',
            playNow: 'Lire maintenant',
            remove: 'Retirer',
            kickedNotice: 'Retiré du salon : {reason}',
            queuedNotice: 'Ajouté à la file du groupe',
            prevEp: 'Précédent',
            nextEp: 'Suivant',
        },
        es: {
            watchParty: 'Watch Party',
            watchTogether: 'Ver juntos',
            queueInGroup: 'Añadir al grupo',
            joinParty: 'Unirse a Watch Party',
            copyInvite: 'Copiar enlace',
            inviteCopied: '¡Enlace copiado!',
            startParty: 'Iniciar reproducción',
            readyAndJoin: 'Listo · Unirse',
            waitingForHost: 'Esperando al anfitrión…',
            waitingForHostToStart: 'Esperando a que el anfitrión inicie la reproducción.',
            leaveParty: 'Salir',
            closeParty: 'Cerrar sala',
            skipIntroGroup: 'Saltar intro (Grupo)',
            pauseForMe: 'Pausar para mí',
            resumeLive: 'Reanudar en vivo',
            viewerLockHint: 'Solo el anfitrión puede adelantar o retroceder.',
            syncOk: 'Sincronizado',
        },
        de: {
            watchParty: 'Watch Party',
            watchTogether: 'Zusammen schauen',
            queueInGroup: 'Zur Gruppe hinzufügen',
            joinParty: 'Watch Party beitreten',
            copyInvite: 'Einladungslink kopieren',
            inviteCopied: 'Einladungslink kopiert!',
            startParty: 'Wiedergabe starten',
            readyAndJoin: 'Bereit & Beitreten',
            waitingForHost: 'Warten auf den Host…',
            waitingForHostToStart: 'Warten darauf, dass der Host die Wiedergabe startet.',
            leaveParty: 'Verlassen',
            closeParty: 'Beenden',
            skipIntroGroup: 'Intro überspringen (Gruppe)',
            pauseForMe: 'Für mich pausieren',
            resumeLive: 'Live fortsetzen',
            viewerLockHint: 'Nur der Host kann spulen oder überspringen.',
            syncOk: 'Synchron',
        },
    };

    function locale() {
        return document.documentElement.getAttribute('lang') || navigator.language || 'en';
    }
    function langCode() {
        const two = locale().split(/[-_]/)[0].toLowerCase();
        return I18N[two] ? two : 'en';
    }
    function t(key, vars) {
        const dict = I18N[langCode()] || I18N.en;
        let s = dict[key] != null ? dict[key] : I18N.en[key];
        if (s == null) return key;
        return String(s).replace(/\{(\w+)\}/g, (_, k) => (vars && vars[k] != null ? vars[k] : ''));
    }

    // ------------------------------------------------------------------ styles

    const CSS = `
html.bg-replace-syncplay .headerSyncPlayButton:not(.bg-headerButton),
html.bg-replace-syncplay .btnSyncPlay:not(.bg-osdButton),
html.bg-replace-syncplay .syncPlayMenuButton { display: none !important; }

html.bg-viewer-locked .osdPositionSlider,
html.bg-viewer-locked .osdPositionSliderContainer,
html.bg-viewer-locked .sliderBubble,
html.bg-viewer-locked .btnRewind,
html.bg-viewer-locked .btnFastForward,
html.bg-viewer-locked .btnPreviousTrack,
html.bg-viewer-locked .btnNextTrack {
    pointer-events: none !important;
    cursor: not-allowed !important;
    opacity: 0.45 !important;
}

html.bg-viewer-locked .skip-button-container,
html.bg-viewer-locked .skip-button,
html.bg-viewer-locked .skipSegmentContainer,
html.bg-viewer-locked .skipSegmentButton,
html.bg-viewer-locked .btnSkipSegment,
html.bg-viewer-locked .btnSkipIntro,
html.bg-viewer-locked #btnSkipIntro,
html.bg-viewer-locked #skipIntro,
html.bg-viewer-locked .skip-intro-button,
html.bg-viewer-locked .skipOverlay,
html.bg-viewer-locked [data-action="skip"],
html.bg-viewer-locked [data-action="skip-intro"],
html.bg-viewer-locked [data-action="skipSegment"],
html.bg-viewer-locked .bg-float-skip {
    display: none !important;
    visibility: hidden !important;
    pointer-events: none !important;
}

.bg-headerButton { position: relative; }
.bg-header-dot {
    position: absolute; top: 6px; right: 6px; width: 8px; height: 8px; border-radius: 50%;
    background: #2ecc71; box-shadow: 0 0 0 2px rgba(0,0,0,.6); display: none;
}
.bg-headerButton.bg-in-room .bg-header-dot { display: block; }

.bg-osdButton { position: relative; display: inline-flex !important; align-items: center; }

.bg-hud-panel {
    position: fixed; right: 1.25em; bottom: 5.5em; z-index: 2147483000;
    width: min(380px, 92vw); max-height: 75vh; overflow-y: auto;
    background: var(--atv-glass-regular-bg, rgba(28, 28, 34, .88));
    backdrop-filter: var(--atv-glass-regular-blur, blur(22px));
    -webkit-backdrop-filter: var(--atv-glass-regular-blur, blur(22px));
    color: var(--atv-label, #F5F5F7);
    border: 1px solid var(--atv-glass-border, rgba(255,255,255,.16));
    border-radius: var(--atv-r-xl, 22px); padding: 1.1em;
    box-shadow: var(--atv-shadow-sheet, 0 18px 48px rgba(0,0,0,.65)); font-size: .92em;
}
.bg-hud-head { display: flex; align-items: center; justify-content: space-between; gap: .5em; margin-bottom: .5em; }
.bg-hud-title { font-weight: 700; font-size: 1.05em; display: flex; align-items: center; gap: .45em; }
.bg-hud-meta { color: var(--atv-label-secondary, #AEAEB2); font-size: .86em; margin-bottom: .35em; }
.bg-hud-code { font-family: var(--atv-font-mono, monospace); background: rgba(255,255,255,.12); padding: .18em .5em; border-radius: var(--atv-r-xs, 8px); letter-spacing: .08em; font-weight: 600; }
.bg-hud-actions { display: flex; flex-wrap: wrap; gap: .45em; margin: .75em 0; }
.bg-hud-peers { display: flex; flex-direction: column; gap: .4em; margin-top: .5em; }
.bg-hud-peer { display: flex; align-items: center; justify-content: space-between; gap: .5em; padding: .45em .65em; border-radius: var(--atv-r-sm, 10px); background: rgba(255,255,255,.07); font-size: .88em; }
.bg-peer-name { display: inline-flex; align-items: center; gap: .35em; font-weight: 600; min-width: 0; }
.bg-peer-name .material-icons { font-size: 1em; color: var(--atv-amber, #FF9F0A); }
.bg-peer-meta { color: var(--atv-label-secondary, #AEAEB2); font-size: .82em; margin-top: .15em; }

.bg-float-btn {
    position: fixed; right: 1.5em; bottom: 7.5em; z-index: 2147482900;
    display: inline-flex; align-items: center; gap: .45em; padding: .75em 1.2em;
    border: 1px solid var(--atv-glass-border, rgba(255,255,255,.22)); border-radius: 999px;
    background: var(--atv-glass-regular-bg, rgba(28, 28, 34, .88)); color: var(--atv-label, #F5F5F7); font-weight: 700; cursor: pointer;
    box-shadow: var(--atv-shadow-sheet, 0 8px 24px rgba(0,0,0,.45));
}
.bg-float-btn.local { left: 50%; right: auto; transform: translateX(-50%); bottom: 6.5em; background: var(--atv-cta-bg, #F5F5F7); color: var(--atv-cta-fg, #0B0B0D); }

.bg-page { max-width: 1180px; margin: 0 auto; padding: 1em 1.5em 4em; }
.bg-hero { position: relative; border-radius: var(--atv-r-xl, 24px); overflow: hidden; background: var(--atv-surface-1, #16161A) center/cover no-repeat; margin-bottom: 1.5em; border: 1px solid var(--atv-hairline, rgba(255,255,255,.14)); }
.bg-hero::after { content: ''; position: absolute; inset: 0; background: linear-gradient(180deg, rgba(11,11,13,.28), rgba(11,11,13,.92)); }
.bg-hero-inner { position: relative; z-index: 1; display: flex; gap: 1.4em; align-items: flex-end; padding: 2em 1.5em 1.5em; color: #fff; flex-wrap: wrap; }
.bg-hero-poster { width: 120px; height: 180px; border-radius: var(--atv-r-md, 14px); background: var(--atv-surface-2, #222228) center/cover no-repeat; flex: 0 0 auto; box-shadow: 0 12px 32px rgba(0,0,0,.55); }
.bg-hero-meta { flex: 1 1 260px; min-width: 0; }
.bg-hero-meta h2 { margin: 0 0 .25em; font-size: 1.65em; }
.bg-hero-badges { display: flex; gap: .5em; align-items: center; margin-bottom: .45em; flex-wrap: wrap; }
.bg-sub { color: var(--atv-label-secondary, #AEAEB2); margin-bottom: .9em; }
.bg-btn-row { display: flex; flex-wrap: wrap; gap: .55em; align-items: center; }
.bg-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 1.25em; }
.bg-card { background: var(--atv-surface-1, #16161A); border: 1px solid var(--atv-separator, rgba(255,255,255,.1)); border-radius: var(--atv-r-lg, 20px); padding: 1.25em 1.4em; margin-bottom: 1.15em; }
.bg-card h2, .bg-card h3 { margin: 0 0 .75em; }
.bg-section-head { display: flex; align-items: center; justify-content: space-between; gap: .75em; margin-bottom: .85em; }
.bg-section-head h3 { margin: 0; }
.bg-refresh-btn { border-radius: 999px; color: var(--atv-label-secondary, #AEAEB2); }
.bg-row { display: flex; align-items: center; justify-content: space-between; gap: .75em; padding: .65em .85em; border-radius: var(--atv-r-md, 14px); background: var(--atv-surface-2, #222228); margin-bottom: .5em; border: 1px solid rgba(255,255,255,.06); }
.bg-row-active { border-color: var(--atv-accent, #0A84FF) !important; background: rgba(10, 132, 255, 0.12) !important; }
.bg-row-main { min-width: 0; flex: 1 1 auto; }
.bg-row-title { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.bg-row-meta { color: var(--atv-label-secondary, #AEAEB2); font-size: .84em; margin-top: .18em; }
.bg-row-actions { display: flex; gap: .4em; flex: 0 0 auto; align-items: center; }
.bg-empty { color: var(--atv-label-secondary, #AEAEB2); font-size: .94em; padding: .35em 0; }
.bg-device-select { padding: .5em .85em; border-radius: var(--atv-r-sm, 10px); background: var(--atv-surface-3, #2C2C34); color: inherit; border: 1px solid var(--atv-hairline, rgba(255,255,255,.16)); max-width: 100%; }
.bg-badge { display: inline-flex; align-items: center; gap: .25em; font-size: .78em; padding: .2em .55em; border-radius: 999px; background: rgba(10,132,255,.2); color: #82C4FF; font-weight: 600; }
.bg-badge .material-icons { font-size: 1em; }
.bg-badge.ok { background: rgba(48,209,88,.18); color: #87F5A3; }
.bg-badge.warn { background: rgba(255,159,10,.2); color: #FFD07B; }
.bg-badge.host { background: rgba(255,255,255,.14); color: var(--atv-label, #F5F5F7); }
.bg-toast {
    position: fixed; left: 50%; bottom: calc(2em + env(safe-area-inset-bottom, 0px));
    z-index: 2147483500; transform: translateX(-50%); max-width: 90vw;
    padding: .75em 1.25em; border-radius: 999px; background: var(--atv-glass-regular-bg, #262a33); color: #fff;
    border: 1px solid var(--atv-glass-border, rgba(255,255,255,.16));
    box-shadow: 0 .35em 1.2em rgba(0,0,0,.45);
}
.bg-toast.err { background: rgba(140, 26, 22, .94); }
.bg-join-bar { display: flex; flex-wrap: wrap; gap: .65em; align-items: center; }
.bg-join-bar input { flex: 1 1 220px; min-width: 0; }
.bg-search-bar { margin-bottom: .9em; }
.bg-search-input { width: 100%; box-sizing: border-box; }
.bg-media-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: .95em; margin-top: .75em; }
.bg-pick-card { cursor: pointer; border-radius: var(--atv-r-md, 14px); overflow: hidden; background: var(--atv-surface-2, #222228); border: 1px solid rgba(255,255,255,.08); transition: transform .18s; text-align: left; padding: 0; color: inherit; }
.bg-pick-card:hover, .bg-pick-card:focus-visible { transform: scale(1.03); outline: 2px solid var(--atv-accent, #0A84FF); }
.bg-pick-img { width: 100%; aspect-ratio: 2/3; background: var(--atv-surface-3, #2C2C34) center/cover no-repeat; }
.bg-pick-title { padding: .55em .65em; font-size: .88em; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

@media (max-width: 600px) {
    .bg-page { padding: .75em .85em 4em; }
    .bg-hero-poster { width: 84px; height: 126px; }
    .bg-hud-panel { right: .5em; left: .5em; width: auto; bottom: 5em; }
}
`;

    // ------------------------------------------------------------------ DOM / API helpers

    function h(tag, attrs, ...children) {
        const node = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs || {})) {
            if (v == null || v === false) continue;
            if (k === 'class') node.className = v;
            else if (k === 'style') node.style.cssText = v;
            else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
            else node.setAttribute(k, v === true ? '' : v);
        }
        for (const c of children.flat()) {
            if (c == null || c === false) continue;
            node.append(c instanceof Node ? c : document.createTextNode(String(c)));
        }
        if ((node.tagName === 'BUTTON' || node.tagName === 'A')
            && /\b(emby-button|paper-icon-button-light)\b/.test(node.className)
            && document.documentElement.classList.contains('layout-tv')) {
            node.classList.add('show-focus');
        }
        return node;
    }

    const icon = (name) => h('span', { class: 'material-icons ' + name, 'aria-hidden': 'true' });

    function toast(msg, kind) {
        document.querySelectorAll('.bg-toast').forEach((n) => n.remove());
        const host = document.fullscreenElement || document.body;
        const el = h('div', { class: 'bg-toast ' + (kind || ''), role: 'status' }, msg);
        host.append(el);
        setTimeout(() => el.remove(), 4000);
    }

    function api() { return window.ApiClient; }

    function getDeviceId() {
        const client = api();
        if (client && typeof client.deviceId === 'function' && client.deviceId()) {
            return client.deviceId();
        }
        let id = localStorage.getItem(DEVICE_STORAGE_KEY);
        if (!id) {
            id = 'bg-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
            localStorage.setItem(DEVICE_STORAGE_KEY, id);
        }
        return id;
    }

    async function callApi(path, opts = {}) {
        const client = api();
        const url = client.getUrl(path, opts.query);
        const headers = {
            Authorization: 'MediaBrowser Token="' + client.accessToken() + '"',
            Accept: 'application/json',
        };
        if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
        const res = await fetch(url, {
            method: opts.method || 'GET',
            headers,
            body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        });
        let data = null;
        try { data = await res.json(); } catch (e) { /* empty */ }
        if (!res.ok) {
            const err = new Error((data && (data.message || data.Message)) || 'HTTP ' + res.status);
            err.status = res.status;
            throw err;
        }
        return data;
    }

    function route() {
        const raw = (location.hash || '').replace(/^#!?\/?/, '');
        const qi = raw.indexOf('?');
        const path = (qi < 0 ? raw : raw.slice(0, qi)).replace(/\.html$/, '').toLowerCase();
        return { path, params: new URLSearchParams(qi < 0 ? '' : raw.slice(qi + 1)) };
    }

    function activePage() {
        const pages = [...document.querySelectorAll('.mainAnimatedPage, [data-role="page"]')]
            .filter((p) => !p.classList.contains('hide') && p.getClientRects().length > 0);
        return pages[pages.length - 1] || null;
    }

    function fmtMs(ms) {
        const total = Math.max(0, Math.floor((ms || 0) / 1000));
        const hPart = Math.floor(total / 3600);
        const mPart = Math.floor((total % 3600) / 60);
        const sPart = total % 60;
        const pad = (n) => String(n).padStart(2, '0');
        return hPart > 0 ? `${hPart}:${pad(mPart)}:${pad(sPart)}` : `${mPart}:${pad(sPart)}`;
    }

    function itemImageUrl(itemId, kind, tag) {
        const client = api();
        if (!client || !itemId) return '';
        return client.getUrl('Items/' + itemId + '/Images/' + kind, {
            maxWidth: kind === 'Backdrop' ? 1280 : 400,
            tag: tag || undefined,
        });
    }

    function inviteUrlFor(code) {
        const base = (cfg && cfg.publicBaseUrl) ? cfg.publicBaseUrl : (location.origin + location.pathname.replace(/\/web\/.*$/i, ''));
        return base.replace(/\/$/, '') + '/BetterGroup/Join/' + encodeURIComponent(code);
    }

    async function copyText(str) {
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(str);
                return true;
            }
        } catch (e) { /* fall back */ }
        try {
            const ta = document.createElement('textarea');
            ta.value = str;
            ta.setAttribute('readonly', '');
            ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;';
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand('copy');
            ta.remove();
            return ok;
        } catch (e) {
            return false;
        }
    }

    function unlockMediaAudio() {
        try {
            const Ctx = window.AudioContext || window.webkitAudioContext;
            if (Ctx) {
                const ctx = new Ctx();
                if (ctx.state === 'suspended') ctx.resume().catch(() => {});
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                gain.gain.value = 0.0001;
                osc.connect(gain);
                gain.connect(ctx.destination);
                osc.start();
                osc.stop(ctx.currentTime + 0.02);
            }
        } catch (e) { /* ignore */ }
    }

    // ------------------------------------------------------------------ state & transport

    let cfg = null;
    const clockSync = new ClockSync(8);
    const mediaClock = new MediaClock();
    const syncTracker = new SmoothSyncTracker();

    const state = {
        room: null,
        connectionId: null,
        transportMode: 'disconnected', // 'ws' | 'sse' | 'disconnected'
        ws: null,
        sse: null,
        wsFailures: 0,
        reconnectDelayMs: 1000,
        reconnectTimer: null,
        hudOpen: false,
        lastDriftMs: 0,
        lastHardSeekAtMs: 0,
        lastLaunchItemId: null,
        lastLaunchEpoch: -1,
        lastLaunchAtMs: 0,
        lastGuardToastAtMs: 0,
        scheduledStartTimer: null,
        programmaticKind: null,
        programmaticUntil: 0,
        programmaticSeekUntil: 0,
        bufferingSinceMs: null,
        lastValidMediaMs: 0,
        hostSeekDebounce: null,
        hostScrubbing: false,
        hostGraceUntil: 0,
        lastHostAnchorAtMs: 0,
        pendingCommands: [],
        devices: [],
        lobbyPicks: [],
        searchQuery: '',
        searchResults: null,
        searchLoading: false,
        lobbyPollTimer: null,
        publicRooms: [],
        lastUiSig: '',
        pendingAutoPlay: null,
        pendingAutoPlayTimer: null,
    };

    const viewerCtrl = new ViewerController({
        isHost: false,
        onRoomCommand: (type, payload) => sendCommand(type, payload),
        onLocalDetached: (detached) => {
            if (state.room) sendCommand('detached', { detached });
            renderVideoOverlays();
            renderLobbyIfActive(true);
        },
        onRevertSeek: (authoritativeMs) => {
            const v = currentVideo();
            if (!v) return;
            state.programmaticSeekUntil = nowMonoMs() + 2500;
            withProgrammaticGuard('seek', () => {
                v.currentTime = mediaClock.toVideoTimeSec(authoritativeMs, v);
            });
            toast(t('viewerLockHint'));
        },
    });

    function normId(id) {
        return String(id || '').replace(/-/g, '').toLowerCase();
    }

    function isHost() {
        if (!state.room || !cfg) return false;
        const hostId = normId(state.room.hostUserId);
        const myId = normId(cfg.userId || (api() && api().getCurrentUserId && api().getCurrentUserId()));
        return !!hostId && hostId === myId;
    }

    function withProgrammaticGuard(kind, fn) {
        state.programmaticKind = kind;
        state.programmaticUntil = nowMonoMs() + 350;
        try {
            return fn();
        } finally {
            setTimeout(() => {
                if (nowMonoMs() >= state.programmaticUntil - 30) {
                    state.programmaticKind = null;
                }
            }, 360);
        }
    }

    function isProgrammatic(kind) {
        return nowMonoMs() <= state.programmaticUntil && (!kind || state.programmaticKind === kind || state.programmaticKind === 'all');
    }

    function guardToast(msg) {
        const now = nowMonoMs();
        if (now - state.lastGuardToastAtMs < 600) return;
        state.lastGuardToastAtMs = now;
        toast(msg);
    }

    function flushPendingCommands() {
        if (!state.pendingCommands.length) return;
        const batch = state.pendingCommands.splice(0, state.pendingCommands.length);
        for (const msg of batch) {
            if (state.ws && state.ws.readyState === WebSocket.OPEN) {
                state.ws.send(JSON.stringify(msg));
            } else if (state.transportMode === 'sse' && state.connectionId) {
                callApi('BetterGroup/Command', {
                    method: 'POST',
                    query: { connectionId: state.connectionId },
                    body: msg,
                }).catch(() => {});
            }
        }
    }

    async function sendCommand(type, payload = {}) {
        if (!state.room && type !== 'join') return;
        const msg = Object.assign({ type, code: state.room ? state.room.joinCode : payload.code }, payload);
        if (state.ws && state.ws.readyState === WebSocket.OPEN) {
            state.ws.send(JSON.stringify(msg));
            return;
        }
        if (state.transportMode === 'sse' && state.connectionId) {
            try {
                const res = await callApi('BetterGroup/Command', {
                    method: 'POST',
                    query: { connectionId: state.connectionId },
                    body: msg,
                });
                if (res && res.type) handleServerMessage(res);
            } catch (e) {
                toast(e.message, 'err');
            }
            return;
        }
        // Queue critical commands while connecting so Host clicks are never silently dropped
        if (type !== 'telemetry' && type !== 'hostAnchor') {
            state.pendingCommands.push(msg);
            connectRealtime();
        }
    }

    function startPingBurst() {
        for (let i = 0; i < 5; i++) {
            setTimeout(() => {
                if (state.ws && state.ws.readyState === WebSocket.OPEN) {
                    state.ws.send(JSON.stringify({ type: 'ping', t0: nowMonoMs() }));
                }
            }, i * 120);
        }
    }

    async function connectSseFallback(existingTicket) {
        if (state.sse) return;
        let ticket = existingTicket;
        if (!ticket) {
            try {
                const ticketRes = await callApi('BetterGroup/Ticket', { method: 'POST', query: { deviceId: getDeviceId() } });
                ticket = ticketRes.ticket;
            } catch (e) {
                scheduleReconnect();
                return;
            }
        }
        try {
            const sseUrl = api().getUrl('BetterGroup/Events', { ticket });
            const es = new EventSource(sseUrl);
            state.sse = es;
            es.addEventListener('hello', (ev) => {
                state.transportMode = 'sse';
                state.reconnectDelayMs = 1000;
                const data = JSON.parse(ev.data);
                handleServerMessage(data);
                if (state.room) sendCommand('join', { code: state.room.joinCode, deviceId: getDeviceId() });
                flushPendingCommands();
                renderLobbyIfActive(true);
            });
            es.addEventListener('message', (ev) => {
                try { handleServerMessage(JSON.parse(ev.data)); } catch (e) { /* ignore */ }
            });
            es.onerror = () => {
                es.close();
                state.sse = null;
                state.transportMode = 'disconnected';
                scheduleReconnect();
            };
        } catch (e) {
            scheduleReconnect();
        }
    }

    async function connectRealtime() {
        if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) return;
        if (state.sse) return;

        let ticketRes;
        try {
            ticketRes = await callApi('BetterGroup/Ticket', { method: 'POST', query: { deviceId: getDeviceId() } });
        } catch (e) {
            scheduleReconnect();
            return;
        }

        const ticket = ticketRes.ticket;
        const token = api() && typeof api().accessToken === 'function' ? api().accessToken() : '';
        if (state.wsFailures < 2 && typeof WebSocket !== 'undefined') {
            const wsUrl = api().getUrl('BetterGroup/ws', token ? { ticket, api_key: token } : { ticket }).replace(/^http/i, 'ws');
            try {
                const ws = new WebSocket(wsUrl);
                state.ws = ws;
                let opened = false;
                let fellBack = false;
                const fallbackNow = () => {
                    if (fellBack || opened) return;
                    fellBack = true;
                    state.ws = null;
                    state.wsFailures = 2;
                    connectSseFallback();
                };
                ws.onopen = () => {
                    opened = true;
                    state.wsFailures = 0;
                    state.reconnectDelayMs = 1000;
                    state.transportMode = 'ws';
                    startPingBurst();
                    if (state.room) {
                        ws.send(JSON.stringify({ type: 'join', code: state.room.joinCode, deviceId: getDeviceId() }));
                    }
                    flushPendingCommands();
                    renderLobbyIfActive(true);
                };
                ws.onmessage = (ev) => {
                    try { handleServerMessage(JSON.parse(ev.data)); } catch (e) { /* ignore */ }
                };
                ws.onclose = () => {
                    state.ws = null;
                    if (!opened) {
                        fallbackNow();
                        return;
                    }
                    state.transportMode = 'disconnected';
                    scheduleReconnect();
                };
                ws.onerror = () => {
                    if (!opened) fallbackNow();
                };
                return;
            } catch (e) {
                state.wsFailures = 2;
            }
        }

        await connectSseFallback(ticket);
    }

    function scheduleReconnect() {
        if (state.reconnectTimer) return;
        const delay = state.reconnectDelayMs;
        state.reconnectDelayMs = Math.min(8000, state.reconnectDelayMs * 2);
        state.reconnectTimer = setTimeout(() => {
            state.reconnectTimer = null;
            connectRealtime();
        }, delay);
    }

    function handleServerMessage(msg) {
        if (!msg || !msg.type) return;
        if (msg.type === 'hello') {
            state.connectionId = msg.connectionId;
            if (typeof msg.serverNowMs === 'number') {
                clockSync.recordSample(nowMonoMs() - 10, msg.serverNowMs, msg.serverNowMs, nowMonoMs());
            }
            return;
        }
        if (msg.type === 'pong') {
            clockSync.recordSample(msg.t0, msg.t1, msg.t2, nowMonoMs());
            return;
        }
        if (msg.type === 'state' && msg.room) {
            onRoomStateUpdate(msg.room);
            return;
        }
        if (msg.type === 'kicked') {
            toast(t('kickedNotice', { reason: msg.reason || t('roomClosed') }), 'err');
            leaveLocalRoomState();
            return;
        }
        if (msg.type === 'error') {
            toast(msg.code === 403 ? t('onlyHostError') : (msg.message || 'Error'), 'err');
        }
    }

    function onRoomStateUpdate(room) {
        const prevRoom = state.room;
        const itemChanged = !prevRoom || !prevRoom.currentItem || !room.currentItem
            || prevRoom.currentItem.itemId !== room.currentItem.itemId;
        const enteredPlaying = room.state === 'playing' && (!prevRoom || prevRoom.state !== 'playing' || prevRoom.epoch !== room.epoch);
        state.room = room;
        viewerCtrl.setRole(isHost());

        const settleMs = cfg && typeof cfg.syncSettleDelayMs === 'number' ? cfg.syncSettleDelayMs : SETTLE_DELAY_MS;
        if (itemChanged && room.currentItem) {
            mediaClock.reset(room.currentItem.itemId);
            state.lastLaunchItemId = null;
            syncTracker.enterSettle(nowMonoMs(), settleMs);
        } else if (enteredPlaying) {
            syncTracker.enterSettle(nowMonoMs(), settleMs);
        }

        // Launch player if the watch party started or switched episodes and we aren't already playing that item.
        if (room.currentItem && room.state !== 'lobby') {
            const activeItemId = mediaClock.itemId;
            const v = currentVideo();
            const needsLaunch = !v || (activeItemId && activeItemId !== room.currentItem.itemId)
                || (state.lastLaunchItemId !== room.currentItem.itemId && state.lastLaunchEpoch !== room.epoch && !v.currentSrc);
            if (needsLaunch && state.lastLaunchItemId !== room.currentItem.itemId) {
                state.lastLaunchItemId = room.currentItem.itemId;
                state.lastLaunchEpoch = room.epoch;
                launchPlaybackLocally(room.currentItem.itemId, room.anchorPositionMs || 0);
            }
        }

        updateRoleBodyClasses();
        applySyncTick();
        renderHeaderBadge();
        renderVideoOverlays();
        renderLobbyIfActive(true);
    }

    function clearPendingAutoPlay() {
        state.pendingAutoPlay = null;
        if (state.pendingAutoPlayTimer) {
            clearInterval(state.pendingAutoPlayTimer);
            state.pendingAutoPlayTimer = null;
        }
    }

    function tryAutoPlayDetailsPage() {
        const p = state.pendingAutoPlay;
        if (!p) return;
        if (Date.now() > p.expiresAt || !state.room || state.room.state === 'lobby') {
            clearPendingAutoPlay();
            return;
        }
        const v = currentVideo();
        if (v && (v.currentSrc || v.src || v.readyState > 0)) {
            clearPendingAutoPlay();
            return;
        }
        const r = route();
        if (r.path !== 'details' || normId(r.params.get('id')) !== normId(p.itemId)) return;
        const page = activePage();
        if (!page) return;
        const btn = (p.positionMs <= 1500
            ? page.querySelector('.mainDetailButtons .btnPlay:not(.hide), .detailButtons .btnPlay:not(.hide), .mainDetailButtons .btnResume:not(.hide), .detailButtons .btnResume:not(.hide)')
            : page.querySelector('.mainDetailButtons .btnResume:not(.hide), .detailButtons .btnResume:not(.hide), .mainDetailButtons .btnPlay:not(.hide), .detailButtons .btnPlay:not(.hide)'));
        if (btn && btn.offsetParent !== null) {
            clearPendingAutoPlay();
            unlockMediaAudio();
            withProgrammaticGuard('autoPlay', () => { btn.click(); });
        }
    }

    async function launchPlaybackLocally(itemId, positionMs) {
        clearPendingAutoPlay();
        if (!state.room || state.room.state === 'lobby') return;
        const targetPos = Math.max(0, positionMs || 0);
        state.lastLaunchAtMs = nowMonoMs();
        try {
            await callApi('BetterGroup/LaunchLocal', {
                method: 'POST',
                body: { deviceId: getDeviceId(), itemId, positionMs: targetPos, joinCode: state.room.joinCode },
            });
        } catch (e) { /* details fallback handles clients without WS /socket */ }

        setTimeout(() => {
            if (!state.room || state.room.state === 'lobby') return;
            if (!state.room.currentItem || normId(state.room.currentItem.itemId) !== normId(itemId)) return;
            const v = currentVideo();
            if (v && (v.currentSrc || v.src || v.readyState > 0)) return;
            state.pendingAutoPlay = { itemId, positionMs: targetPos, expiresAt: Date.now() + 15000 };
            const detailsHash = '#/details?id=' + encodeURIComponent(itemId);
            if (route().path !== 'details' || normId(route().params.get('id')) !== normId(itemId)) {
                location.hash = detailsHash;
            }
            tryAutoPlayDetailsPage();
            state.pendingAutoPlayTimer = setInterval(tryAutoPlayDetailsPage, 250);
        }, 900);
    }

    function leaveLocalRoomState() {
        clearPendingAutoPlay();
        if (state.scheduledStartTimer) {
            clearTimeout(state.scheduledStartTimer);
            state.scheduledStartTimer = null;
        }
        state.room = null;
        state.lastLaunchItemId = null;
        viewerCtrl.setRole(false);
        viewerCtrl.detachedLocal = false;
        const v = currentVideo();
        if (v) {
            withProgrammaticGuard('all', () => { v.playbackRate = 1.0; });
        }
        updateRoleBodyClasses();
        renderHeaderBadge();
        renderVideoOverlays();
        renderLobbyIfActive(true);
    }

    // ------------------------------------------------------------------ fetch hook for exact stream offset calibration

    function installFetchCalibrationHook() {
        if (window.__bgFetchHooked) return;
        window.__bgFetchHooked = true;
        const origFetch = window.fetch.bind(window);
        window.fetch = function (input, init) {
            try {
                const url = typeof input === 'string' ? input : (input && input.url) || '';
                if (url && !canShowSkipIntro(state.room, isHost()) && isSkipSegmentFetchUrl(url) && typeof Response !== 'undefined') {
                    const emptyPayload = /\/MediaSegments\//i.test(url)
                        ? { Items: [], TotalRecordCount: 0, StartIndex: 0 }
                        : {};
                    return Promise.resolve(new Response(JSON.stringify(emptyPayload), {
                        status: 200,
                        headers: { 'Content-Type': 'application/json; charset=utf-8' },
                    }));
                }
                if (url && /StartTimeTicks=/i.test(url)) {
                    mediaClock.calibrateFromHlsUrl(url, state.room && state.room.currentItem ? state.room.currentItem.itemId : null);
                }
                if (url && /\/Sessions\/Playing(\/Progress)?(\?|$)/i.test(url) && init && typeof init.body === 'string') {
                    const body = JSON.parse(init.body);
                    const v = currentVideo();
                    if (body && typeof body.PositionTicks === 'number') {
                        const isStablePlaying = !!(v && !v.paused && v.readyState >= 3 && v.currentTime > 0.2);
                        mediaClock.calibrateFromTicks(
                            body.PositionTicks,
                            v ? v.currentTime : 0,
                            body.PlayMethod,
                            body.ItemId,
                            isStablePlaying
                        );
                    }
                    // If Host switched to a different Jellyfin item locally while hosting, sync the group to it
                    if (body && body.ItemId && state.room && isHost() && state.room.state !== 'lobby'
                        && state.room.currentItem && normId(body.ItemId) !== normId(state.room.currentItem.itemId)
                        && !/\/Progress(\?|$)/i.test(url)) {
                        sendCommand('setItem', { itemId: body.ItemId, positionMs: (body.PositionTicks || 0) / 10000 });
                    }
                }
            } catch (e) { /* never interfere with Jellyfin fetch */ }
            return origFetch(input, init);
        };
    }

    // ------------------------------------------------------------------ video element binding & 3-tier sync loop

    let boundVideo = null;

    function currentVideo() {
        const videos = document.querySelectorAll('video');
        for (const v of videos) {
            if (v.isConnected && (v.currentSrc || v.src || v.readyState > 0)) return v;
        }
        return videos[0] || null;
    }

    function bindVideoListeners(v) {
        if (!v || v === boundVideo) return;
        boundVideo = v;

        v.addEventListener('pause', () => {
            if (!state.room || state.room.state === 'lobby' || isProgrammatic('pause')) return;
            const mediaMs = mediaClock.getMediaTimeMs(v);
            if (isHost()) {
                state.hostGraceUntil = nowMonoMs() + 1500;
                state.room.state = 'paused';
                state.room.anchorPositionMs = mediaMs;
                state.room.anchorServerTimeMs = clockSync.serverNow();
                if (state.scheduledStartTimer) { clearTimeout(state.scheduledStartTimer); state.scheduledStartTimer = null; }
            }
            const res = viewerCtrl.handleUserPause(mediaMs);
            if (res.detachedLocal) {
                toast(t('pausedLocally'));
            }
        });

        v.addEventListener('play', () => {
            if (!state.room || isProgrammatic('play')) return;
            const mediaMs = mediaClock.getMediaTimeMs(v);
            if (isHost()) {
                if (state.room.state === 'lobby') return;
                state.hostGraceUntil = nowMonoMs() + 1500;
                state.room.state = 'playing';
                state.room.anchorPositionMs = mediaMs;
                state.room.anchorServerTimeMs = clockSync.serverNow();
                v.playbackRate = 1.0;
            }
            const res = viewerCtrl.handleUserPlay(mediaMs, state.room.state);
            if (res.scope === 'blocked') {
                withProgrammaticGuard('pause', () => v.pause());
                if (state.room.state === 'lobby') {
                    guardToast(t('waitingForHostToStart'));
                } else if (state.room.state === 'paused' && (nowMonoMs() - state.lastLaunchAtMs > 4000)) {
                    guardToast(t('onlyHostError'));
                }
                return;
            }
            if (res.scope === 'localResync') {
                const settleMs = cfg && typeof cfg.syncSettleDelayMs === 'number' ? cfg.syncSettleDelayMs : SETTLE_DELAY_MS;
                const liveTargetMs = computeTargetPositionMs(state.room, clockSync.serverNow());
                const softCeil = cfg && typeof cfg.softSyncCeilingMs === 'number' ? cfg.softSyncCeilingMs : SEEK_DRIFT_THRESHOLD_MS;
                if (Math.abs(liveTargetMs - mediaMs) > softCeil) {
                    const targetSec = mediaClock.toVideoTimeSec(liveTargetMs, v);
                    state.programmaticSeekUntil = nowMonoMs() + 2500;
                    syncTracker.recordSeek(nowMonoMs(), settleMs);
                    withProgrammaticGuard('seek', () => { v.currentTime = targetSec; });
                } else {
                    syncTracker.enterSettle(nowMonoMs(), settleMs);
                }
                applySyncTick();
            }
        });

        const commitHostSeek = () => {
            if (!state.room || !isHost()) return;
            state.hostScrubbing = false;
            state.hostGraceUntil = nowMonoMs() + 1500;
            const posMs = mediaClock.getMediaTimeMs(v);
            state.room.anchorPositionMs = posMs;
            state.room.anchorServerTimeMs = clockSync.serverNow();
            const seg = findActiveOrLandingSegment(posMs);
            if (seg) {
                sendCommand('skipSegment', { endMs: seg.endMs });
            } else {
                sendCommand('seek', { positionMs: posMs });
            }
        };

        v.addEventListener('seeking', () => {
            if (!state.room || state.room.state === 'lobby' || isProgrammatic('seek')) return;
            const mediaMs = mediaClock.getMediaTimeMs(v);
            if (!isHost()) {
                // Ignore async programmatic seeks and small internal MSE/HLS segment alignments
                if (nowMonoMs() <= state.programmaticSeekUntil) return;
                if (Math.abs(mediaMs - state.lastValidMediaMs) < 2500) return;
                const targetMs = computeTargetPositionMs(state.room, clockSync.serverNow());
                viewerCtrl.handleUserSeek(mediaMs, targetMs || state.lastValidMediaMs);
                return;
            }
            state.hostScrubbing = true;
            state.hostGraceUntil = nowMonoMs() + 1500;
            clearTimeout(state.hostSeekDebounce);
            state.hostSeekDebounce = setTimeout(commitHostSeek, 250);
        });

        v.addEventListener('seeked', () => {
            if (!state.room || !isHost() || isProgrammatic('seek')) return;
            if (state.hostScrubbing) {
                clearTimeout(state.hostSeekDebounce);
                state.hostSeekDebounce = setTimeout(commitHostSeek, 120);
            }
        });

        v.addEventListener('canplay', () => {
            if (!state.room || state.room.state !== 'preparing') return;
            maybeReportReady(v);
        });

        v.addEventListener('ended', () => {
            if (!state.room || !isHost()) return;
            if (state.room.queue && state.room.queueIndex + 1 < state.room.queue.length) {
                sendCommand('nextEpisode');
            }
        });
    }

    function findActiveOrLandingSegment(posMs) {
        if (!state.room || !state.room.segments) return null;
        return state.room.segments.find((s) => Math.abs(posMs - s.endMs) <= 1500) || null;
    }

    function maybeReportReady(v) {
        if (!state.room || state.room.state !== 'preparing' || viewerCtrl.detachedLocal) return;
        const sec = v.currentTime || 0;
        let aheadSec = 0;
        for (let i = 0; i < v.buffered.length; i++) {
            if (sec >= v.buffered.start(i) - 0.1 && sec <= v.buffered.end(i)) {
                aheadSec = v.buffered.end(i) - sec;
                break;
            }
        }
        if (v.readyState >= 2 || aheadSec >= 1.2) {
            const self = (state.room.members || []).find((m) => m.connectionId === state.connectionId);
            if (!self || self.readyEpoch !== state.room.epoch) {
                sendCommand('ready', { epoch: state.room.epoch, positionMs: mediaClock.getMediaTimeMs(v) });
            }
        }
    }

    function applySyncTick() {
        const v = currentVideo();
        if (v) bindVideoListeners(v);
        if (!state.room || !v) return;

        if (state.room.state === 'lobby') {
            if (!isHost() && !v.paused) {
                withProgrammaticGuard('pause', () => v.pause());
            }
            return;
        }

        if (state.room.state === 'preparing') {
            if (isHost() && state.hostScrubbing) return;
            const targetSec = mediaClock.toVideoTimeSec(state.room.anchorPositionMs || 0, v);
            if (!v.paused) withProgrammaticGuard('pause', () => v.pause());
            if (((!isHost() && Math.abs((v.currentTime || 0) - targetSec) > 0.6)
                || (isHost() && (state.room.anchorPositionMs || 0) > 0 && Math.abs((v.currentTime || 0) - targetSec) > 1.5))
                && nowMonoMs() > state.programmaticSeekUntil - 500) {
                state.programmaticSeekUntil = nowMonoMs() + 2500;
                withProgrammaticGuard('seek', () => { v.currentTime = targetSec; });
            }
            maybeReportReady(v);
            return;
        }

        const mediaMs = mediaClock.getMediaTimeMs(v);
        state.lastValidMediaMs = mediaMs;
        const localNow = nowMonoMs();
        const settleMs = cfg && typeof cfg.syncSettleDelayMs === 'number' ? cfg.syncSettleDelayMs : SETTLE_DELAY_MS;
        const softCeil = cfg && typeof cfg.softSyncCeilingMs === 'number' ? cfg.softSyncCeilingMs : SEEK_DRIFT_THRESHOLD_MS;
        const decision = chooseSyncAction({
            room: state.room,
            serverNowMs: clockSync.serverNow(),
            mediaTimeMs: mediaMs,
            playMethod: mediaClock.playMethod,
            softSyncCeilingMs: softCeil,
            syncSettleDelayMs: settleMs,
            bufferedRanges: v.buffered,
            toVideoTimeSec: (ms) => mediaClock.toVideoTimeSec(ms, v),
            lastHardSeekAtMs: state.lastHardSeekAtMs,
            localNowMs: localNow,
            detachedLocal: viewerCtrl.detachedLocal,
            isPaused: v.paused,
            isHost: isHost(),
            hostScrubbing: state.hostScrubbing,
            hostGraceActive: localNow < state.hostGraceUntil,
            tracker: syncTracker,
        });

        state.lastDriftMs = Math.round(decision.driftMs || 0);

        if (decision.action === 'reanchorHost') {
            if (localNow - state.lastHostAnchorAtMs >= 3000) {
                state.lastHostAnchorAtMs = localNow;
                sendCommand('hostAnchor', { positionMs: mediaMs });
            }
            return;
        }

        if (decision.action === 'pause') {
            if (state.scheduledStartTimer) { clearTimeout(state.scheduledStartTimer); state.scheduledStartTimer = null; }
            if (v.playbackRate !== 1.0) v.playbackRate = 1.0;
            if (!v.paused) withProgrammaticGuard('pause', () => v.pause());
            return;
        }

        if (decision.action === 'scheduleStart') {
            if (v.playbackRate !== 1.0) v.playbackRate = 1.0;
            if (!v.paused) withProgrammaticGuard('pause', () => v.pause());
            if (!isHost() && Math.abs((v.currentTime || 0) - decision.targetVideoSec) > 0.6) {
                state.programmaticSeekUntil = localNow + 2500;
                withProgrammaticGuard('seek', () => { v.currentTime = decision.targetVideoSec; });
            }
            if (!state.scheduledStartTimer) {
                state.scheduledStartTimer = setTimeout(() => {
                    state.scheduledStartTimer = null;
                    syncTracker.enterSettle(nowMonoMs(), settleMs);
                    v.playbackRate = 1.0;
                    if (v.paused) {
                        withProgrammaticGuard('play', () => { v.play().catch(() => {}); });
                    }
                }, Math.max(0, decision.waitMs));
            }
            return;
        }

        if (decision.action === 'slew' || decision.action === 'playAndSlew') {
            v.preservesPitch = true;
            v.mozPreservesPitch = true;
            v.webkitPreservesPitch = true;
            if (v.playbackRate !== decision.rate) v.playbackRate = decision.rate;
            if (decision.action === 'playAndSlew' && v.paused) {
                syncTracker.enterSettle(localNow, settleMs);
                withProgrammaticGuard('play', () => { v.play().catch(() => {}); });
            }
            return;
        }

        if (decision.action === 'fastSeek') {
            state.lastHardSeekAtMs = localNow;
            state.programmaticSeekUntil = localNow + 2500;
            v.playbackRate = 1.0;
            withProgrammaticGuard('all', () => {
                v.currentTime = decision.targetVideoSec;
                if (state.room.state === 'playing' && v.paused) v.play().catch(() => {});
            });
            return;
        }

        if (decision.action === 'hardSeek' && state.room.currentItem) {
            state.lastHardSeekAtMs = localNow;
            state.programmaticSeekUntil = localNow + 2500;
            v.playbackRate = 1.0;
            withProgrammaticGuard('seek', () => {
                if (mediaClock.playMethod === 'DirectPlay') {
                    v.currentTime = decision.targetVideoSec;
                } else {
                    launchPlaybackLocally(state.room.currentItem.itemId, decision.targetMs);
                }
            });
        }
    }

    function sendTelemetryTick() {
        if (!state.room || state.transportMode === 'disconnected') return;
        const v = currentVideo();
        const mediaMs = v ? mediaClock.getMediaTimeMs(v) : 0;
        const now = nowMonoMs();
        const rawBuffering = !!(v && state.room.state === 'playing' && !viewerCtrl.detachedLocal && !v.paused && v.readyState < 3);
        if (rawBuffering) {
            if (state.bufferingSinceMs === null) state.bufferingSinceMs = now;
        } else {
            state.bufferingSinceMs = null;
        }
        const buffering = state.bufferingSinceMs !== null && (now - state.bufferingSinceMs >= 1500);
        sendCommand('telemetry', {
            positionMs: mediaMs,
            driftMs: state.lastDriftMs,
            rttMs: clockSync.bestRttMs,
            playMethod: mediaClock.playMethod,
            buffering,
        });
    }

    // ------------------------------------------------------------------ 3-layer viewer seek/drag & skip-intro lock

    const VIEWER_OSD_LOCK_SELECTOR = '.osdPositionSlider, .btnRewind, .btnFastForward, .btnPreviousTrack, .btnNextTrack';
    const SKIP_INTRO_SELECTOR = [
        '.skip-button-container',
        '.skip-button',
        '.skipSegmentContainer',
        '.skipSegmentButton',
        '.btnSkipSegment',
        '.btnSkipIntro',
        '#btnSkipIntro',
        '#skipIntro',
        '.skip-intro-button',
        '.skipOverlay',
        '[data-action="skip"]',
        '[data-action="skip-intro"]',
        '[data-action="skipSegment"]',
        '.bg-float-skip',
    ].join(', ');
    const VIEWER_PLAY_TRIGGER_SELECTOR = [
        '.btnPlay',
        '.btnResume',
        '[data-action="play"]',
        '[data-action="resume"]',
        '[data-action="instantmix"]',
        '[data-action="playallfromhere"]',
        '.cardOverlayFab-primary',
    ].join(', ');

    function updateRoleBodyClasses() {
        const lockViewer = !!(state.room && !isHost());
        document.documentElement.classList.toggle('bg-viewer-locked', lockViewer);
        document.documentElement.classList.toggle('bg-replace-syncplay', !!(cfg && cfg.replaceSyncPlay));

        if (lockViewer) {
            document.querySelectorAll(VIEWER_OSD_LOCK_SELECTOR).forEach((el) => {
                el.setAttribute('tabindex', '-1');
                el.setAttribute('aria-disabled', 'true');
            });
            document.querySelectorAll(SKIP_INTRO_SELECTOR).forEach((el) => {
                el.setAttribute('tabindex', '-1');
                el.setAttribute('aria-disabled', 'true');
                el.setAttribute('aria-hidden', 'true');
                el.dataset.bgHiddenSkip = '1';
                if ('disabled' in el) el.disabled = true;
            });
            document.querySelectorAll('.bg-float-skip').forEach((el) => el.remove());
        } else {
            document.querySelectorAll(VIEWER_OSD_LOCK_SELECTOR).forEach((el) => {
                if (el.getAttribute('aria-disabled') === 'true') {
                    el.removeAttribute('aria-disabled');
                    if (el.getAttribute('tabindex') === '-1') el.removeAttribute('tabindex');
                }
            });
            document.querySelectorAll('[data-bg-hidden-skip="1"]').forEach((el) => {
                delete el.dataset.bgHiddenSkip;
                el.removeAttribute('aria-hidden');
                el.removeAttribute('aria-disabled');
                if (el.getAttribute('tabindex') === '-1') el.removeAttribute('tabindex');
                if ('disabled' in el) el.disabled = false;
            });
        }
    }

    function installViewerInputGuards() {
        window.addEventListener('keydown', (e) => {
            if (!state.room || isHost() || !currentVideo()) return;
            if (state.room.state !== 'lobby' && isBlockedViewerSeekKey(e)) {
                e.preventDefault();
                e.stopImmediatePropagation();
                guardToast(t('viewerLockHint'));
                return;
            }
            if (isBlockedViewerPlayKey(e, state.room.state, viewerCtrl.detachedLocal)) {
                e.preventDefault();
                e.stopImmediatePropagation();
                guardToast(state.room.state === 'lobby' ? t('waitingForHostToStart') : t('onlyHostError'));
            }
        }, true);

        // Track Host dragging Jellyfin's native timeline slider so sync loop never snaps back mid-drag
        window.addEventListener('pointerdown', (e) => {
            if (!state.room || !isHost()) return;
            if (e.target && e.target.closest && e.target.closest('.osdPositionSlider, .osdPositionSliderContainer')) {
                state.hostScrubbing = true;
                state.hostGraceUntil = nowMonoMs() + 2000;
            }
        }, true);
        window.addEventListener('pointerup', () => {
            if (state.hostScrubbing && state.room && isHost()) {
                state.hostGraceUntil = nowMonoMs() + 1500;
                setTimeout(() => { state.hostScrubbing = false; }, 200);
            }
        }, true);

        // Intercept Host Next/Previous Episode clicks in Jellyfin's native VideoOSD so the group switches together
        window.addEventListener('click', (e) => {
            if (!state.room || state.room.state === 'lobby' || !isHost() || !currentVideo()) return;
            const nextBtn = e.target && e.target.closest ? e.target.closest('.btnNextTrack') : null;
            if (nextBtn && state.room.queue && state.room.queueIndex + 1 < state.room.queue.length) {
                e.preventDefault();
                e.stopImmediatePropagation();
                sendCommand('nextEpisode');
                return;
            }
            const prevBtn = e.target && e.target.closest ? e.target.closest('.btnPreviousTrack') : null;
            if (prevBtn && state.room.queue && state.room.queueIndex > 0) {
                e.preventDefault();
                e.stopImmediatePropagation();
                sendCommand('prevEpisode');
            }
        }, true);

        const blockViewerInteraction = (e) => {
            if (!state.room || isHost()) return;
            const el = e.target && e.target.closest ? e.target : null;
            if (!el) return;
            if (el.closest('.bg-page, .bg-hud-panel, .bg-float-btn')) return;

            if (!isProgrammatic('autoPlay') && el.closest(VIEWER_PLAY_TRIGGER_SELECTOR)) {
                e.preventDefault();
                e.stopImmediatePropagation();
                guardToast(state.room.state === 'lobby' ? t('waitingForHostToStart') : t('onlyHostError'));
                return;
            }

            if (state.room.state !== 'playing' && !viewerCtrl.detachedLocal && currentVideo() && el.closest('.btnPause, .osdPlayPauseButton')) {
                e.preventDefault();
                e.stopImmediatePropagation();
                guardToast(state.room.state === 'lobby' ? t('waitingForHostToStart') : t('onlyHostError'));
                return;
            }

            const locked = el.closest(VIEWER_OSD_LOCK_SELECTOR + ', .osdPositionSliderContainer, ' + SKIP_INTRO_SELECTOR);
            if (locked) {
                e.preventDefault();
                e.stopImmediatePropagation();
                guardToast(t('viewerLockHint'));
            }
        };
        window.addEventListener('pointerdown', blockViewerInteraction, true);
        window.addEventListener('mousedown', blockViewerInteraction, true);
        window.addEventListener('touchstart', blockViewerInteraction, { capture: true, passive: false });
        window.addEventListener('click', blockViewerInteraction, true);
    }

    // ------------------------------------------------------------------ header, details & OSD HUD

    function renderHeaderBadge() {
        if (!cfg || !cfg.nav) return;

        // Modern MUI header
        const muiSearch = document.querySelector('.MuiToolbar-root a[href^="#/search"]');
        if (muiSearch && !muiSearch.parentElement.querySelector('.bg-headerButton')) {
            const btn = muiSearch.cloneNode(true);
            btn.classList.add('bg-headerButton');
            btn.classList.remove('Mui-disabled');
            btn.removeAttribute('aria-disabled');
            btn.setAttribute('href', '#/' + ROUTE);
            btn.setAttribute('aria-label', t('watchParty'));
            btn.setAttribute('title', t('watchParty'));
            btn.addEventListener('click', (e) => {
                if (currentVideo() && state.room) {
                    e.preventDefault();
                    e.stopPropagation();
                    state.hudOpen = !state.hudOpen;
                    renderVideoOverlays();
                }
            });
            const svg = btn.querySelector('svg');
            if (svg) {
                svg.setAttribute('viewBox', '0 0 24 24');
                svg.innerHTML = '<path d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z"></path>';
            }
            btn.append(h('span', { class: 'bg-header-dot' }));
            muiSearch.before(btn);
        }

        // Legacy header
        const headerRight = document.querySelector('.skinHeader .headerRight');
        if (headerRight && !headerRight.querySelector('.bg-headerButton')) {
            const btn = h('button', {
                type: 'button',
                class: 'headerButton headerButtonRight paper-icon-button-light bg-headerButton',
                title: t('watchParty'),
                'aria-label': t('watchParty'),
                onclick: () => {
                    if (currentVideo() && state.room) {
                        state.hudOpen = !state.hudOpen;
                        renderVideoOverlays();
                    } else {
                        location.hash = '#/' + ROUTE;
                    }
                },
            }, icon('groups'), h('span', { class: 'bg-header-dot' }));
            const searchBtn = headerRight.querySelector('.headerSearchButton');
            if (searchBtn) searchBtn.before(btn);
            else headerRight.prepend(btn);
        }

        document.querySelectorAll('.bg-headerButton').forEach((b) => {
            b.classList.toggle('bg-in-room', !!state.room);
        });
        document.querySelectorAll('a[href^="#/bettergroup"][target]').forEach((a) => {
            a.removeAttribute('target');
            a.removeAttribute('rel');
        });
    }

    function detailIconButton(cls, iconName, label, onClick) {
        return h('button', {
            is: 'emby-button',
            type: 'button',
            class: 'button-flat detailButton emby-button ' + cls,
            title: label,
            'aria-label': label,
            onclick: onClick,
        },
        h('div', { class: 'detailButton-content' },
            h('span', { class: 'material-icons detailButton-icon ' + iconName, 'aria-hidden': 'true' })));
    }

    function ensureDetailPageButtons() {
        const r = route();
        if (r.path !== 'details') return;
        const itemId = r.params.get('id');
        if (!itemId) return;
        const page = activePage();
        if (!page) return;
        const container = page.querySelector('.mainDetailButtons, .detailButtons');
        if (!container) return;

        const moreBtn = container.querySelector('.btnMoreCommands');
        const insert = (btn) => { if (moreBtn) moreBtn.before(btn); else container.append(btn); };

        if (!container.querySelector('.bg-detail-btn')) {
            insert(detailIconButton('bg-detail-btn', 'groups', t('watchTogether'), () => createPartyForItem(itemId)));
        }

        const existingQueue = container.querySelector('.bg-detail-queue-btn');
        if (state.room && isHost()) {
            if (!existingQueue) {
                insert(detailIconButton('bg-detail-queue-btn', 'playlist_add', t('queueInGroup'), async () => {
                    const targetId = await resolvePlayableItemId(itemId, null);
                    if (!targetId) {
                        toast(t('noPlayableEpisode'), 'err');
                        return;
                    }
                    await sendCommand('queueAdd', { itemId: targetId });
                    toast(t('queuedNotice'));
                }));
            }
        } else if (existingQueue) {
            existingQueue.remove();
        }
    }

    async function resolvePlayableItemId(itemId, itemType) {
        const client = api();
        const uid = client.getCurrentUserId();
        let resolvedType = itemType;
        let seriesId = itemId;
        if (!resolvedType) {
            try {
                const details = await client.getJSON(client.getUrl('Users/' + uid + '/Items/' + itemId));
                resolvedType = details && details.Type;
                if (details && details.SeriesId) seriesId = details.SeriesId;
            } catch (e) { /* fall back to raw id */ }
        }
        if (resolvedType === 'Season') {
            try {
                const eps = await client.getJSON(client.getUrl('Shows/' + seriesId + '/Episodes', { UserId: uid, SeasonId: itemId, Limit: 1 }));
                const ep = eps && eps.Items && eps.Items[0];
                if (ep && ep.Id) return ep.Id;
            } catch (e) { /* ignore */ }
            return null;
        }
        if (resolvedType !== 'Series') return itemId;
        try {
            const nextUp = await client.getJSON(client.getUrl('Shows/NextUp', { UserId: uid, SeriesId: itemId, Limit: 1 }));
            const nextItem = nextUp && nextUp.Items && nextUp.Items[0];
            if (nextItem && nextItem.Id) return nextItem.Id;
        } catch (e) { /* fall back to episodes */ }
        try {
            const eps = await client.getJSON(client.getUrl('Shows/' + itemId + '/Episodes', { UserId: uid, Limit: 1 }));
            const ep = eps && eps.Items && eps.Items[0];
            if (ep && ep.Id) return ep.Id;
        } catch (e) { /* ignore */ }
        return null;
    }

    async function createPartyForItem(itemId, itemType) {
        unlockMediaAudio();
        try {
            toast(t('loadingEpisode'));
            const targetId = await resolvePlayableItemId(itemId, itemType || null);
            if (!targetId) {
                toast(t('noPlayableEpisode'), 'err');
                return;
            }
            const room = await callApi('BetterGroup/Rooms', {
                method: 'POST',
                body: { itemId: targetId, isPublic: true },
            });
            state.room = room;
            await connectRealtime();
            await sendCommand('join', { code: room.joinCode, deviceId: getDeviceId() });
            if (await copyText(inviteUrlFor(room.joinCode))) toast(t('inviteCopied'));
            location.hash = '#/' + ROUTE;
        } catch (e) {
            toast(e.message, 'err');
        }
    }

    function renderVideoOverlays() {
        const v = currentVideo();
        const osdHost = document.fullscreenElement || document.body;

        // Clean up floating elements when no video is playing
        if (!v || !state.room || state.room.state === 'lobby') {
            document.querySelectorAll('.bg-hud-panel, .bg-float-btn').forEach((n) => n.remove());
            document.querySelectorAll('.bg-osdButton').forEach((n) => n.remove());
            return;
        }

        // Inject clean icon-only OSD button (no +ms pill)
        const osdButtons = document.querySelector('.videoOsdBottom .buttons, .videoOsdBottom-buttons');
        if (osdButtons && !osdButtons.querySelector('.bg-osdButton')) {
            const osdBtn = h('button', {
                type: 'button',
                class: 'paper-icon-button-light autoSize bg-osdButton',
                title: t('watchParty'),
                'aria-label': t('watchParty'),
                onclick: () => { state.hudOpen = !state.hudOpen; renderVideoOverlays(); },
            }, icon('groups'));
            osdButtons.append(osdBtn);
        }

        // Host-only Skip Intro / Recap / Outro floating button
        const mediaMs = mediaClock.getMediaTimeMs(v);
        const allowSkip = canShowSkipIntro(state.room, isHost());
        const seg = allowSkip && state.room.segments
            ? state.room.segments.find((s) => mediaMs >= s.startMs && mediaMs < s.endMs - 1000)
            : null;
        if (seg && !state.hudOpen) {
            const segKey = `${seg.type}:${Math.round(seg.startMs)}:${Math.round(seg.endMs)}`;
            const existingSkip = osdHost.querySelector('.bg-float-skip');
            const label = seg.type === 'Recap' ? t('skipRecapGroup')
                : seg.type === 'Outro' ? t('skipOutroGroup')
                    : t('skipIntroGroup');
            if (!existingSkip || existingSkip.dataset.segKey !== segKey) {
                document.querySelectorAll('.bg-float-skip').forEach((n) => n.remove());
                osdHost.append(h('button', {
                    type: 'button',
                    class: 'bg-float-btn bg-float-skip',
                    'data-seg-key': segKey,
                    onclick: () => {
                        if (!isHost()) return;
                        if (seg.type === 'Outro' && state.room.queueIndex + 1 < state.room.queue.length) {
                            sendCommand('nextEpisode');
                        } else {
                            state.hostGraceUntil = nowMonoMs() + 2000;
                            state.programmaticSeekUntil = nowMonoMs() + 2500;
                            withProgrammaticGuard('seek', () => {
                                v.currentTime = mediaClock.toVideoTimeSec(seg.endMs, v);
                            });
                            sendCommand('skipSegment', { endMs: seg.endMs });
                        }
                    },
                }, icon('skip_next'), h('span', null, label)));
            }
        } else {
            document.querySelectorAll('.bg-float-skip').forEach((n) => n.remove());
        }

        // Viewer "Resume & Sync to Live" pill when locally paused
        const existingLocal = osdHost.querySelector('.bg-float-btn.local');
        if (!isHost() && viewerCtrl.detachedLocal) {
            if (!existingLocal) {
                osdHost.append(h('button', {
                    type: 'button',
                    class: 'bg-float-btn local',
                    onclick: () => {
                        viewerCtrl.handleUserPlay(mediaClock.getMediaTimeMs(v), state.room.state);
                        applySyncTick();
                    },
                }, icon('play_arrow'), h('span', null, t('resumeLive'))));
            }
        } else if (existingLocal) {
            existingLocal.remove();
        }

        // Expandable HUD popover
        const existingHud = osdHost.querySelector('.bg-hud-panel');
        if (!state.hudOpen) {
            if (existingHud) existingHud.remove();
            return;
        }
        const hostControls = isHost()
            ? [
                h('button', { type: 'button', class: 'emby-button raised', onclick: () => sendCommand('prevEpisode') }, icon('skip_previous'), h('span', null, t('prevEp'))),
                h('button', {
                    type: 'button', class: 'emby-button raised button-submit',
                    onclick: () => sendCommand(state.room.state === 'playing' ? 'pause' : 'play', { positionMs: mediaClock.getMediaTimeMs(v) }),
                }, icon(state.room.state === 'playing' ? 'pause' : 'play_arrow'), h('span', null, state.room.state === 'playing' ? 'Pause' : 'Play')),
                h('button', { type: 'button', class: 'emby-button raised', onclick: () => sendCommand('nextEpisode') }, icon('skip_next'), h('span', null, t('nextEp'))),
            ]
            : [
                h('button', {
                    type: 'button', class: 'emby-button raised button-submit',
                    onclick: () => {
                        if (viewerCtrl.detachedLocal) {
                            viewerCtrl.handleUserPlay(mediaClock.getMediaTimeMs(v), state.room.state);
                        } else {
                            withProgrammaticGuard('pause', () => v.pause());
                            viewerCtrl.handleUserPause(mediaClock.getMediaTimeMs(v));
                        }
                        applySyncTick();
                    },
                }, icon(viewerCtrl.detachedLocal ? 'play_arrow' : 'pause'), h('span', null, viewerCtrl.detachedLocal ? t('resumeLive') : t('pauseForMe'))),
                h('button', {
                    type: 'button', class: 'emby-button raised',
                    onclick: () => {
                        const liveMs = computeTargetPositionMs(state.room, clockSync.serverNow());
                        const settleMs = cfg && typeof cfg.syncSettleDelayMs === 'number' ? cfg.syncSettleDelayMs : SETTLE_DELAY_MS;
                        state.lastHardSeekAtMs = nowMonoMs();
                        state.programmaticSeekUntil = nowMonoMs() + 2500;
                        syncTracker.recordSeek(nowMonoMs(), settleMs);
                        withProgrammaticGuard('all', () => {
                            v.playbackRate = 1.0;
                            v.currentTime = mediaClock.toVideoTimeSec(liveMs, v);
                            if (state.room.state === 'playing' && v.paused) v.play().catch(() => {});
                        });
                    },
                }, icon('sync'), h('span', null, t('resyncNow'))),
            ];

        const humanPhase = (m) => {
            if (m.phase === 'detachedLocal') return t('pausedLocally');
            if (m.phase === 'slewing') return `${t('syncSlewing')} · ${Math.round(m.driftMs || 0)}ms`;
            if (m.phase === 'buffering') return t('syncBuffering');
            if (m.phase === 'preparing') return t('syncPreparing');
            return `${t('syncOk')} · ${Math.round(m.driftMs || 0)}ms`;
        };

        const panel = h('div', { class: 'bg-hud-panel', role: 'dialog', 'aria-label': t('watchParty') },
            h('div', { class: 'bg-hud-head' },
                h('div', { class: 'bg-hud-title' }, icon('groups'), h('span', null, t('watchParty')), h('span', { class: 'bg-hud-code' }, state.room.joinCode)),
                h('button', { type: 'button', class: 'paper-icon-button-light', 'aria-label': 'Close', onclick: () => { state.hudOpen = false; renderVideoOverlays(); } }, icon('close'))),
            h('div', { class: 'bg-hud-meta' },
                `${state.room.currentItem.title} · ${fmtMs(mediaClock.getMediaTimeMs(v))} · ${mediaClock.playMethod}`),
            h('div', { class: 'bg-hud-actions' },
                ...hostControls,
                h('button', {
                    type: 'button', class: 'emby-button raised',
                    onclick: async () => {
                        try { await navigator.clipboard.writeText(inviteUrlFor(state.room.joinCode)); toast(t('inviteCopied')); } catch (e) { /* ignore */ }
                    },
                }, icon('share'), h('span', null, t('copyInvite'))),
                h('button', {
                    type: 'button', class: 'emby-button raised',
                    onclick: async () => {
                        await sendCommand('leave');
                        leaveLocalRoomState();
                    },
                }, icon('logout'), h('span', null, t('leaveParty')))),
            h('div', { class: 'bg-hud-peers' },
                ...(state.room.members || []).map((m) => h('div', { class: 'bg-hud-peer' },
                    h('span', { class: 'bg-peer-name' }, m.isHost ? icon('star') : null, h('span', null, m.username + (m.playMethod !== 'DirectPlay' ? ' · ' + m.playMethod : ''))),
                    h('span', { class: 'bg-badge ' + (m.phase === 'detachedLocal' ? 'warn' : 'ok') }, humanPhase(m))))));

        if (existingHud) existingHud.replaceWith(panel);
        else osdHost.append(panel);
    }

    // ------------------------------------------------------------------ lobby page (#/bettergroup)

    async function refreshLobbyData() {
        try {
            const [roomsRes, devRes] = await Promise.all([
                callApi('BetterGroup/Rooms'),
                cfg && cfg.nativeBridge ? callApi('BetterGroup/Devices', { query: { excludeDeviceId: getDeviceId() } }) : Promise.resolve({ devices: [] }),
            ]);
            state.publicRooms = (roomsRes && roomsRes.rooms) || [];
            state.devices = (devRes && devRes.devices) || [];

            if (!state.room && !state.lobbyPicks.length) {
                const client = api();
                const resume = await client.getJSON(client.getUrl('Users/' + client.getCurrentUserId() + '/Items/Resume', { Limit: 8, MediaTypes: 'Video', Fields: 'PrimaryImageAspectRatio' }));
                const latest = await client.getJSON(client.getUrl('Users/' + client.getCurrentUserId() + '/Items/Latest', { Limit: 8, IncludeItemTypes: 'Movie,Episode' }));
                const seen = new Set();
                state.lobbyPicks = [...((resume && resume.Items) || []), ...(Array.isArray(latest) ? latest : [])]
                    .filter((i) => {
                        if (!i || !i.Id || seen.has(i.Id)) return false;
                        seen.add(i.Id);
                        return true;
                    })
                    .slice(0, 10);
            }
            renderLobbyIfActive(true);
        } catch (e) { /* ignore */ }
    }

    let lobbySearchTimer = null;

    async function searchLibraryForParty(query) {
        const q = (query || '').trim();
        state.searchQuery = q;
        if (!q) {
            state.searchResults = null;
            state.searchLoading = false;
            renderLobbyIfActive(true);
            return;
        }
        state.searchLoading = true;
        renderLobbyIfActive(true);
        try {
            const client = api();
            const res = await client.getJSON(client.getUrl('Users/' + client.getCurrentUserId() + '/Items', {
                SearchTerm: q,
                IncludeItemTypes: 'Movie,Series,Episode',
                Recursive: true,
                Limit: 12,
                Fields: 'PrimaryImageAspectRatio',
            }));
            if (state.searchQuery !== q) return;
            state.searchResults = (res && res.Items) || [];
        } catch (e) {
            if (state.searchQuery === q) state.searchResults = [];
        } finally {
            if (state.searchQuery === q) {
                state.searchLoading = false;
                renderLobbyIfActive(true);
            }
        }
    }

    function ensureLobbyPolling(active) {
        if (!active) {
            if (state.lobbyPollTimer) {
                clearInterval(state.lobbyPollTimer);
                state.lobbyPollTimer = null;
            }
            return;
        }
        if (!state.lobbyPollTimer) {
            state.lobbyPollTimer = setInterval(() => {
                if (document.visibilityState === 'visible' && route().path === ROUTE) {
                    refreshLobbyData();
                }
            }, 8000);
        }
    }

    function renderLobbyIfActive(force) {
        const r = route();
        if (r.path !== ROUTE) {
            ensureLobbyPolling(false);
            document.querySelectorAll('.bg-page').forEach((n) => n.classList.add('hide'));
            return;
        }
        ensureLobbyPolling(true);
        const page = activePage();
        if (!page) return;

        // Take over jellyfin-web's unknown-route page cleanly, unhiding .bg-page if hidden by another plugin
        [...page.children].forEach((c) => {
            if (c.classList.contains('bg-page')) {
                c.classList.remove('hide');
                delete c.dataset.sbHidden;
            } else {
                c.classList.add('hide');
            }
        });

        let root = page.querySelector('.bg-page');
        if (!root) {
            root = h('div', { class: 'bg-page' });
            page.append(root);
            refreshLobbyData();
        }
        root.classList.remove('hide');
        delete root.dataset.sbHidden;

        const sig = JSON.stringify({
            room: state.room,
            transport: state.transportMode,
            devices: state.devices,
            rooms: state.publicRooms,
            picks: state.lobbyPicks.length,
            searchQ: state.searchQuery,
            searchLoading: state.searchLoading,
            searchCount: state.searchResults ? state.searchResults.length : -1,
        });
        if (!force && sig === state.lastUiSig) return;
        state.lastUiSig = sig;

        const titleEl = document.querySelector('.skinHeader .pageTitle');
        if (titleEl) titleEl.textContent = t('watchParty');
        document.title = t('watchParty');

        if (!state.room) {
            const codeInput = h('input', {
                is: 'emby-input',
                type: 'text',
                class: 'emby-input bg-code-input',
                placeholder: t('joinCodePlaceholder'),
                maxlength: 12,
                'aria-label': t('joinParty'),
            });
            const joinBtn = h('button', {
                type: 'button',
                class: 'emby-button raised button-submit',
            }, icon('login'), h('span', null, t('joinParty')));

            const joinByCode = async (rawCode) => {
                const code = (rawCode != null ? rawCode : codeInput.value).trim().toUpperCase();
                if (!code) {
                    toast(t('enterRoomCode'), 'err');
                    return;
                }
                joinBtn.disabled = true;
                try {
                    await callApi('BetterGroup/Rooms/' + encodeURIComponent(code));
                    unlockMediaAudio();
                    await connectRealtime();
                    await sendCommand('join', { code, deviceId: getDeviceId() });
                } catch (e) {
                    toast(e && e.status === 404 ? t('roomNotFound', { code }) : (e.message || t('roomNotFound', { code })), 'err');
                } finally {
                    joinBtn.disabled = false;
                }
            };
            joinBtn.onclick = () => joinByCode();
            codeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); joinByCode(); } });

            const searchInput = h('input', {
                type: 'search',
                class: 'emby-input bg-search-input',
                placeholder: t('searchLibraryPlaceholder'),
                value: state.searchQuery || '',
                'aria-label': t('searchLibraryPlaceholder'),
            });
            searchInput.addEventListener('input', () => {
                clearTimeout(lobbySearchTimer);
                const val = searchInput.value;
                lobbySearchTimer = setTimeout(() => searchLibraryForParty(val), 320);
            });
            searchInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    clearTimeout(lobbySearchTimer);
                    searchLibraryForParty(searchInput.value);
                }
            });

            const activeSearch = !!(state.searchQuery && state.searchQuery.trim());
            const itemsToShow = activeSearch ? (state.searchResults || []) : state.lobbyPicks;
            const pickEmptyText = activeSearch
                ? (state.searchLoading ? t('searchingLibrary') : t('noSearchResults'))
                : t('pickMediaEmpty');

            const isTv = document.documentElement.classList.contains('layout-tv');
            const pickCards = itemsToShow.map((item) => h('button', {
                type: 'button',
                class: 'bg-pick-card' + (isTv ? ' show-focus' : ''),
                onclick: () => createPartyForItem(item.Id, item.Type),
            },
            h('div', {
                class: 'bg-pick-img',
                style: 'background-image:url("' + itemImageUrl(item.SeriesId || item.Id, 'Primary') + '")',
            }),
            h('div', { class: 'bg-pick-title' }, item.SeriesName ? `${item.SeriesName} · ${item.Name}` : item.Name)));

            const prevFocusSearch = document.activeElement && document.activeElement.classList.contains('bg-search-input');

            root.replaceChildren(
                h('div', { class: 'bg-card' },
                    h('h2', null, t('watchParty')),
                    h('div', { class: 'bg-join-bar' }, codeInput, joinBtn)),
                h('div', { class: 'bg-card' },
                    h('div', { class: 'bg-section-head' },
                        h('h3', null, t('publicRooms')),
                        h('button', {
                            type: 'button',
                            class: 'paper-icon-button-light bg-refresh-btn',
                            title: t('refreshRooms'),
                            'aria-label': t('refreshRooms'),
                            onclick: () => refreshLobbyData(),
                        }, icon('refresh'))),
                    state.publicRooms.length
                        ? h('div', null, ...state.publicRooms.map((rm) => h('div', { class: 'bg-row' },
                            h('div', { class: 'bg-row-main' },
                                h('div', { class: 'bg-row-title' }, rm.currentItem ? rm.currentItem.title : rm.name),
                                h('div', { class: 'bg-row-meta' }, `${rm.joinCode} · ${rm.hostUsername} · ${rm.memberCount} watching`)),
                            h('button', {
                                type: 'button', class: 'emby-button raised button-submit',
                                onclick: () => joinByCode(rm.joinCode),
                            }, h('span', null, t('joinAction'))))))
                        : h('div', { class: 'bg-empty' }, t('noPublicRooms'))),
                h('div', { class: 'bg-card' },
                    h('h3', null, activeSearch ? t('startPartySection') : t('continueWatching')),
                    h('div', { class: 'bg-search-bar' }, searchInput),
                    pickCards.length
                        ? h('div', { class: 'bg-media-grid' }, ...pickCards)
                        : h('div', { class: 'bg-empty' }, pickEmptyText)));

            if (prevFocusSearch) {
                const si = root.querySelector('.bg-search-input');
                if (si) {
                    si.focus();
                    const len = si.value.length;
                    try { si.setSelectionRange(len, len); } catch (e) { /* ignore */ }
                }
            }
            return;
        }

        // Active Room Lobby
        const rm = state.room;
        const item = rm.currentItem;
        const backdropStyle = item ? `background-image:url("${itemImageUrl(item.itemId, 'Backdrop', item.backdropTag)}")` : '';
        const posterStyle = item ? `background-image:url("${itemImageUrl(item.itemId, 'Primary', item.primaryImageTag)}")` : '';
        const subtitle = item && item.seriesName
            ? `${item.seriesName} · S${String(item.seasonNumber || 1).padStart(2, '0')}E${String(item.episodeNumber || 1).padStart(2, '0')}`
            : (rm.name || '');

        const self = (rm.members || []).find((m) => m.connectionId === state.connectionId);
        const deviceSelect = cfg && cfg.nativeBridge
            ? h('select', {
                class: 'emby-select bg-device-select',
                onchange: (e) => sendCommand('bridgeDevice', { sessionId: e.target.value || null }),
            },
            h('option', { value: '' }, t('noBridge')),
            ...state.devices.map((d) => h('option', {
                value: d.sessionId,
                selected: self && self.bridgedSessionId === d.sessionId ? 'selected' : null,
            }, `${d.deviceName} (${d.clientName})`)))
            : null;

        const viewerCanJoin = canStartOrJoinPlayback(rm, false);
        const primaryCta = isHost()
            ? h('button', {
                type: 'button',
                class: 'emby-button raised button-submit',
                disabled: !item,
                onclick: async () => {
                    unlockMediaAudio();
                    await sendCommand('start', { positionMs: rm.anchorPositionMs || 0 });
                },
            }, icon('play_arrow'), h('span', null, t('startParty')))
            : h('button', {
                type: 'button',
                class: 'emby-button raised button-submit',
                disabled: !viewerCanJoin,
                onclick: async () => {
                    if (!canStartOrJoinPlayback(rm, isHost())) {
                        guardToast(t('waitingForHostToStart'));
                        return;
                    }
                    unlockMediaAudio();
                    const v = currentVideo();
                    if (rm.state === 'preparing' && v && (v.currentSrc || v.src || v.readyState > 0)) {
                        await sendCommand('ready', { epoch: rm.epoch, positionMs: rm.anchorPositionMs || 0 });
                    } else if (item) {
                        await launchPlaybackLocally(item.itemId, computeTargetPositionMs(rm, clockSync.serverNow()));
                    }
                },
            }, icon(viewerCanJoin ? 'check_circle' : 'hourglass_empty'),
            h('span', null, viewerCanJoin ? t('readyAndJoin') : t('waitingForHost')));

        root.replaceChildren(
            h('div', { class: 'bg-hero', style: backdropStyle },
                h('div', { class: 'bg-hero-inner' },
                    h('div', { class: 'bg-hero-poster', style: posterStyle }),
                    h('div', { class: 'bg-hero-meta' },
                        h('div', { class: 'bg-hero-badges' },
                            h('span', { class: 'bg-hud-code' }, rm.joinCode),
                            h('span', { class: 'bg-badge' }, rm.state.toUpperCase()),
                            h('span', { class: 'bg-badge ok' }, state.transportMode === 'sse' ? t('statusSse') : (state.transportMode === 'ws' ? t('statusWs') : t('statusConnecting')))),
                        h('h2', null, item ? item.title : rm.name),
                        h('div', { class: 'bg-sub' }, subtitle),
                        h('div', { class: 'bg-btn-row' },
                            primaryCta,
                            h('button', {
                                type: 'button', class: 'emby-button raised',
                                onclick: async () => {
                                    if (await copyText(inviteUrlFor(rm.joinCode))) toast(t('inviteCopied'));
                                },
                            }, icon('share'), h('span', null, t('copyInvite'))),
                            h('button', {
                                type: 'button', class: 'emby-button raised',
                                onclick: async () => {
                                    await sendCommand('leave');
                                    leaveLocalRoomState();
                                },
                            }, icon('logout'), h('span', null, t('leaveParty'))),
                            isHost() ? h('button', {
                                type: 'button', class: 'emby-button raised',
                                onclick: async () => {
                                    await callApi('BetterGroup/Rooms/' + encodeURIComponent(rm.joinCode), { method: 'DELETE' });
                                    leaveLocalRoomState();
                                },
                            }, icon('stop'), h('span', null, t('closeParty'))) : null)))),
            h('div', { class: 'bg-grid' },
                h('div', { class: 'bg-card' },
                    h('h3', null, t('participants', { n: (rm.members || []).length })),
                    deviceSelect ? h('div', { class: 'bg-row' },
                        h('span', null, t('tvBridge')), deviceSelect) : null,
                    ...(rm.members || []).map((m) => h('div', { class: 'bg-row' },
                        h('div', { class: 'bg-row-main' },
                            h('div', { class: 'bg-row-title' },
                                h('strong', null, m.username),
                                ' ',
                                h('span', { class: 'bg-badge ' + (m.isHost ? 'host' : '') }, m.isHost ? icon('star') : null, h('span', null, m.isHost ? t('host') : t('viewer'))),
                                m.bridgedDeviceName ? h('span', { class: 'bg-badge' }, icon('tv'), h('span', null, m.bridgedDeviceName)) : null),
                            h('div', { class: 'bg-row-meta' }, `${m.phase} · ${m.playMethod} · ${m.rttMs || 0} ms`)),
                        isHost() && !m.isHost ? h('div', { class: 'bg-row-actions' },
                            h('button', { type: 'button', class: 'emby-button raised', onclick: () => sendCommand('transferHost', { targetUserId: m.userId }) }, t('makeHost')),
                            h('button', { type: 'button', class: 'emby-button raised', onclick: () => sendCommand('kick', { connectionId: m.connectionId }) }, t('kick'))) : null))),
                h('div', { class: 'bg-card' },
                    h('h3', null, t('upNext', { n: (rm.queue || []).length })),
                    (rm.queue && rm.queue.length)
                        ? h('div', null, ...rm.queue.map((q, idx) => h('div', { class: 'bg-row' + (idx === rm.queueIndex ? ' bg-row-active' : '') },
                            h('div', { class: 'bg-row-main' },
                                h('div', { class: 'bg-row-title' },
                                    (q.seasonNumber != null ? `S${String(q.seasonNumber).padStart(2, '0')}E${String(q.episodeNumber || 1).padStart(2, '0')} · ` : '') + q.title)),
                            isHost() && idx !== rm.queueIndex ? h('div', { class: 'bg-row-actions' },
                                h('button', { type: 'button', class: 'emby-button raised', onclick: () => sendCommand('setItem', { itemId: q.itemId, positionMs: 0 }) }, t('playNow')),
                                h('button', { type: 'button', class: 'emby-button raised', onclick: () => sendCommand('queueRemove', { index: idx }) }, t('remove'))) : null)))
                        : h('div', { class: 'bg-empty' }, t('noQueue')))));
    }

    // ------------------------------------------------------------------ boot & routing

    function interceptNavLinks() {
        document.addEventListener('click', (e) => {
            const a = e.target.closest && e.target.closest('a[href]');
            if (!a) return;
            const href = a.getAttribute('href') || '';
            if (!/^#\/bettergroup(\?|$)/i.test(href)) return;
            e.preventDefault();
            e.stopPropagation();
            if (location.hash !== href) location.hash = href;
        }, true);
    }

    async function handlePendingInvite() {
        const r = route();
        let code = r.path === ROUTE ? r.params.get('join') : null;
        if (!code) {
            try { code = sessionStorage.getItem(JOIN_STORAGE_KEY); } catch (e) { /* ignore */ }
        }
        if (!code) return;
        try { sessionStorage.removeItem(JOIN_STORAGE_KEY); } catch (e) { /* ignore */ }
        code = code.trim().toUpperCase();
        if (!code) return;

        await connectRealtime();
        await sendCommand('join', { code, deviceId: getDeviceId() });
        if (route().path !== ROUTE) location.hash = '#/' + ROUTE;
    }

    function uiTick() {
        renderHeaderBadge();
        ensureDetailPageButtons();
        updateRoleBodyClasses();
        renderVideoOverlays();
        renderLobbyIfActive(false);
        tryAutoPlayDetailsPage();
    }

    async function boot() {
        const client = api();
        if (!client || !client.accessToken || !client.accessToken() || !client.getCurrentUserId()) {
            return setTimeout(boot, 700);
        }

        try {
            cfg = await callApi('BetterGroup/Config');
        } catch (e) {
            return setTimeout(boot, 8000);
        }

        console.info('[BetterGroup] ' + window.__betterGroup.version + ' active', cfg);
        document.head.append(h('style', { id: 'better-group-css' }, CSS));

        installFetchCalibrationHook();
        installViewerInputGuards();
        interceptNavLinks();

        setInterval(applySyncTick, SYNC_TICK_MS);
        setInterval(sendTelemetryTick, TELEMETRY_TICK_MS);
        setInterval(uiTick, UI_TICK_MS);
        setInterval(() => {
            if (state.ws && state.ws.readyState === WebSocket.OPEN) {
                state.ws.send(JSON.stringify({ type: 'ping', t0: nowMonoMs() }));
            }
        }, 15000);

        window.addEventListener('hashchange', () => setTimeout(() => { uiTick(); handlePendingInvite(); }, 60));
        document.addEventListener('viewshow', () => setTimeout(uiTick, 60));
        window.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && state.hudOpen) {
                state.hudOpen = false;
                renderVideoOverlays();
            }
        });

        uiTick();
        handlePendingInvite();
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
})(typeof globalThis !== 'undefined' ? globalThis : window);
