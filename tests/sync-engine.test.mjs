import test from 'node:test';
import assert from 'node:assert/strict';

import '../Jellyfin.Plugin.BetterGroup/Web/better-group.js';

const {
    ClockSync,
    MediaClock,
    SmoothSyncTracker,
    computeGentlePlaybackRate,
    chooseSyncAction,
    isBlockedViewerSeekKey,
    isBlockedViewerPlayKey,
    canStartOrJoinPlayback,
    canShowSkipIntro,
    isSkipSegmentFetchUrl,
    ViewerController,
    MIN_RATE,
    MAX_RATE,
} = globalThis.__betterGroupCore;

test('ClockSync selects minimum-RTT sample to reject asymmetric jitter spikes', () => {
    const sync = new ClockSync(8);
    sync.recordSample(1000, 1505, 1505, 1210);
    sync.recordSample(2000, 2505, 2505, 2010); // clean 10ms RTT => offset = 500
    sync.recordSample(3000, 3900, 3900, 3020);

    assert.equal(sync.bestRttMs, 10);
    assert.equal(sync.offsetMs, 500);
    assert.equal(sync.serverNow(4000), 4500);
});

test('MediaClock handles both PTS-reset HLS and -copyts HLS without double-counting StartTimeTicks', () => {
    const itemId = 'item-123';

    // Case A: PTS-reset HLS (video.currentTime starts near 0 while StartTimeTicks = 300s)
    const ptsReset = new MediaClock();
    ptsReset.calibrateFromHlsUrl('/Videos/item-123/master.m3u8?StartTimeTicks=3000000000', itemId);
    assert.equal(ptsReset.playMethod, 'Transcode');
    assert.equal(ptsReset.getMediaTimeMs({ currentTime: 12.5 }), 312_500);

    // Case B: -copyts HLS (video.currentTime ALREADY starts at 312.5s while StartTimeTicks = 300s)
    const copyTs = new MediaClock();
    copyTs.calibrateFromHlsUrl('/Videos/item-123/master.m3u8?StartTimeTicks=3000000000', itemId);
    assert.equal(copyTs.getMediaTimeMs({ currentTime: 312.5 }), 312_500); // NOT 612,500!

    // Case C: Authoritative PositionTicks calibration overrides hint and refines keyframe snap offset
    ptsReset.calibrateFromTicks(3_140_000_000, 12.0, 'Transcode', itemId, true);
    assert.equal(ptsReset.getMediaTimeMs({ currentTime: 12.0 }), 314_000);
});

test('4.0s settle grace and 2.5s dwell filter ignore startup instability and 1s jitter spikes', () => {
    const tracker = new SmoothSyncTracker();
    tracker.enterSettle(10_000, 4000);

    // During 4.0s settle window, even 4s of drift must hold 1.00x with zero seeks
    for (let t = 10_000; t < 14_000; t += 250) {
        const res = tracker.evaluate({ rawDriftMs: 4000, localNowMs: t, isBuffered: true });
        assert.equal(res.action, 'hold');
        assert.equal(res.rate, 1.0);
        assert.equal(res.settling, true);
    }

    // Transient 1.0s jitter spike after settle (4 ticks of 500ms drift, then back to 0ms) -> stays at 1.00x
    for (let t = 14_000; t < 15_000; t += 250) {
        const res = tracker.evaluate({ rawDriftMs: 500, localNowMs: t, isBuffered: true });
        assert.equal(res.action, 'hold');
        assert.equal(res.rate, 1.0);
    }
    for (let t = 15_000; t < 17_000; t += 250) {
        const res = tracker.evaluate({ rawDriftMs: 0, localNowMs: t, isBuffered: true });
        assert.equal(res.action, 'hold');
        assert.equal(res.rate, 1.0);
    }
});

test('Ultra-gentle slewing (+/-1% to +/-3.5%, 2s rate throttle) converges +/-6.0s drift with ZERO seeks', () => {
    for (const initialDriftMs of [6000, -6000]) {
        const tracker = new SmoothSyncTracker();
        tracker.enterSettle(0, 4000);

        let serverNowMs = 0;
        let hostPosMs = 60_000;
        let peerPosMs = 60_000 - initialDriftMs;
        let seeks = 0;
        let prevRate = 1.0;
        let lastRateChangeAt = -Infinity;

        const room = {
            state: 'playing',
            currentItem: { itemId: 'movie-1' },
            anchorPositionMs: 60_000,
            anchorServerTimeMs: 0,
            playbackSpeed: 1.0,
        };

        // Simulate 325 seconds in 250ms ticks (3s@3.5% + 2s@2% + 0.92s@1% + 6.5s settle/dwell ≈ 285s)
        for (let step = 0; step < 1300; step++) {
            const decision = chooseSyncAction({
                room,
                serverNowMs,
                mediaTimeMs: peerPosMs,
                playMethod: 'Transcode',
                softSyncCeilingMs: 15_000,
                syncSettleDelayMs: 4000,
                bufferedRanges: [{ start: 0, end: 500 }],
                localNowMs: serverNowMs,
                isPaused: false,
                tracker,
            });

            if (decision.action === 'fastSeek' || decision.action === 'hardSeek') seeks++;
            const rate = decision.rate ?? 1.0;
            assert.ok(rate >= MIN_RATE && rate <= MAX_RATE, `Rate ${rate} out of gentle bounds [${MIN_RATE}, ${MAX_RATE}]`);

            if (rate !== prevRate) {
                if (rate !== 1.0) {
                    assert.ok(
                        serverNowMs - lastRateChangeAt >= 2000,
                        `Rate changed too frequently (${serverNowMs - lastRateChangeAt}ms) from ${prevRate} to ${rate}`
                    );
                }
                lastRateChangeAt = serverNowMs;
                prevRate = rate;
            }

            serverNowMs += 250;
            hostPosMs += 250;
            peerPosMs += 250 * rate;
        }

        const finalDrift = Math.abs(hostPosMs - peerPosMs);
        assert.equal(seeks, 0, 'Must never seek for drift within 15s soft ceiling');
        assert.ok(finalDrift <= 100, `Expected <=100ms final drift, got ${finalDrift}ms`);
    }

    assert.equal(computeGentlePlaybackRate(90, 1.0, 15_000), 1.0);
    assert.equal(computeGentlePlaybackRate(500, 1.0, 15_000), 1.01);
    assert.equal(computeGentlePlaybackRate(-2000, 1.0, 15_000), 0.98);
    assert.equal(computeGentlePlaybackRate(8000, 1.0, 15_000), 1.035);
});

test('Last-resort seek fires only after >15s drift persists 3s and enforces 12s unified cooldown', () => {
    const tracker = new SmoothSyncTracker();
    tracker.enterSettle(0, 4000);

    // Move past 4s settle, feed 25s drift: should NOT seek for the first 2.75s of dwell
    let firstSeekAt = null;
    for (let t = 4000; t <= 8000; t += 250) {
        const res = tracker.evaluate({ rawDriftMs: 25_000, localNowMs: t, isBuffered: true });
        if (res.action === 'fastSeek' || res.action === 'hardSeek') {
            firstSeekAt = t;
            break;
        }
    }
    assert.equal(firstSeekAt, 7000); // 4000ms settle + 3000ms seek dwell

    // Immediately after seek: 4s fresh settle window -> holds 1.00x even if GOP keyframe snapped 5s off
    const rightAfter = tracker.evaluate({ rawDriftMs: 5000, localNowMs: 8000, isBuffered: true });
    assert.equal(rightAfter.action, 'hold');
    assert.equal(rightAfter.settling, true);

    // Even if huge 25s drift persisted again at t=14_500 (7.5s after first seek < 12s cooldown), NO second seek allowed!
    for (let t = 11_000; t <= 16_000; t += 250) {
        const res = tracker.evaluate({ rawDriftMs: 25_000, localNowMs: t, isBuffered: true });
        assert.notEqual(res.action, 'fastSeek');
        assert.notEqual(res.action, 'hardSeek');
    }

    // Once 12s cooldown has elapsed (t >= 19_000), seek is allowed again
    const allowedAgain = tracker.evaluate({ rawDriftMs: 25_000, localNowMs: 19_250, isBuffered: false });
    assert.equal(allowedAgain.action, 'hardSeek');
});

test('Viewer local pause enters DetachedLocal without mutating room state and re-syncs to live on resume', () => {
    const sent = [];
    const detachedStates = [];
    const ctrl = new ViewerController({
        isHost: false,
        onRoomCommand: (type, payload) => sent.push({ type, payload }),
        onLocalDetached: (d) => detachedStates.push(d),
    });

    const pauseRes = ctrl.handleUserPause(45_000);
    assert.equal(pauseRes.scope, 'local');
    assert.equal(pauseRes.detachedLocal, true);
    assert.equal(sent.length, 0);
    assert.deepEqual(detachedStates, [true]);

    const room = {
        state: 'playing',
        currentItem: { itemId: 'm1' },
        anchorPositionMs: 45_000,
        anchorServerTimeMs: 10_000,
        playbackSpeed: 1.0,
    };
    const whilePaused = chooseSyncAction({
        room,
        serverNowMs: 25_000,
        mediaTimeMs: 45_000,
        detachedLocal: true,
        isPaused: true,
    });
    assert.equal(whilePaused.action, 'none');

    const playRes = ctrl.handleUserPlay(45_000);
    assert.equal(playRes.scope, 'localResync');
    assert.equal(ctrl.detachedLocal, false);
    assert.deepEqual(detachedStates, [true, false]);
});

test('Viewer seek/drag attempts and seek hotkeys are blocked and reverted to calibrated Host position', () => {
    const reverted = [];
    const sent = [];
    const ctrl = new ViewerController({
        isHost: false,
        onRoomCommand: (type, payload) => sent.push({ type, payload }),
        onRevertSeek: (ms) => reverted.push(ms),
    });

    const seekAttempt = ctrl.handleUserSeek(90_000, 32_500);
    assert.equal(seekAttempt.allowed, false);
    assert.equal(seekAttempt.revertedToMs, 32_500);
    assert.deepEqual(reverted, [32_500]);
    assert.equal(sent.length, 0);

    assert.equal(isBlockedViewerSeekKey({ key: 'ArrowLeft' }), true);
    assert.equal(isBlockedViewerSeekKey({ key: 'ArrowRight' }), true);
    assert.equal(isBlockedViewerSeekKey({ key: 'l' }), true);
    assert.equal(isBlockedViewerSeekKey({ key: 'j' }), true);
    assert.equal(isBlockedViewerSeekKey({ key: '5' }), true);
    assert.equal(isBlockedViewerSeekKey({ key: 'N', shiftKey: true }), true);

    assert.equal(isBlockedViewerSeekKey({ key: ' ' }), false);
    assert.equal(isBlockedViewerSeekKey({ key: 'k' }), false);
    assert.equal(isBlockedViewerSeekKey({ key: 'm' }), false);
    assert.equal(isBlockedViewerSeekKey({ key: 'f' }), false);
    assert.equal(isBlockedViewerSeekKey({ key: 'ArrowUp' }), false);
    assert.equal(isBlockedViewerSeekKey({ key: 'ArrowLeft', target: { tagName: 'INPUT' } }), false);
});

test('Host playback is authoritative: never force-unpaused or snapped back during pause/play/scrub', () => {
    const sent = [];
    const ctrl = new ViewerController({
        isHost: true,
        onRoomCommand: (type, payload) => sent.push({ type, payload }),
    });

    assert.equal(ctrl.handleUserPause(30_000).scope, 'room');
    assert.equal(ctrl.handleUserPlay(30_000).scope, 'room');
    assert.equal(ctrl.handleUserSeek(95_000, 30_000).allowed, true);
    assert.deepEqual(sent.map((s) => s.type), ['pause', 'play', 'seek']);

    const playingRoom = {
        state: 'playing',
        currentItem: { itemId: 'm1' },
        anchorPositionMs: 30_000,
        anchorServerTimeMs: 10_000,
        playbackSpeed: 1.0,
    };

    const hostPaused = chooseSyncAction({
        room: playingRoom,
        serverNowMs: 10_200,
        mediaTimeMs: 30_000,
        isHost: true,
        isPaused: true,
    });
    assert.equal(hostPaused.action, 'none');

    const hostScrubbing = chooseSyncAction({
        room: playingRoom,
        serverNowMs: 12_000,
        mediaTimeMs: 180_000,
        isHost: true,
        isPaused: false,
        hostScrubbing: true,
    });
    assert.equal(hostScrubbing.action, 'none');

    const hostReanchor = chooseSyncAction({
        room: playingRoom,
        serverNowMs: 12_000,
        mediaTimeMs: 31_000,
        isHost: true,
        isPaused: false,
    });
    assert.equal(hostReanchor.action, 'reanchorHost');
    assert.equal(hostReanchor.targetMs, 31_000);
});

test('Viewers cannot start playback until the group host starts it', () => {
    const lobbyRoom = {
        state: 'lobby',
        currentItem: { itemId: 'm1' },
        anchorPositionMs: 0,
        anchorServerTimeMs: 0,
        playbackSpeed: 1.0,
    };
    const preparingRoom = { ...lobbyRoom, state: 'preparing' };
    const playingRoom = { ...lobbyRoom, state: 'playing' };
    const pausedRoom = { ...lobbyRoom, state: 'paused' };

    // Lobby CTA gating: only host can start in lobby; viewers can join only after host starts
    assert.equal(canStartOrJoinPlayback(lobbyRoom, false), false);
    assert.equal(canStartOrJoinPlayback(lobbyRoom, true), true);
    assert.equal(canStartOrJoinPlayback(preparingRoom, false), true);
    assert.equal(canStartOrJoinPlayback(playingRoom, false), true);
    assert.equal(canStartOrJoinPlayback(pausedRoom, false), true);

    // Sync engine pauses any unpaused viewer video while room is in lobby
    assert.equal(chooseSyncAction({ room: lobbyRoom, isHost: false, isPaused: false, serverNowMs: 0, mediaTimeMs: 0 }).action, 'pause');
    assert.equal(chooseSyncAction({ room: lobbyRoom, isHost: false, isPaused: true, serverNowMs: 0, mediaTimeMs: 0 }).action, 'none');
    assert.equal(chooseSyncAction({ room: lobbyRoom, isHost: true, isPaused: false, serverNowMs: 0, mediaTimeMs: 0 }).action, 'none');

    // ViewerController blocks viewer play attempts when room is not playing
    const sent = [];
    const viewer = new ViewerController({
        isHost: false,
        onRoomCommand: (type, payload) => sent.push({ type, payload }),
    });
    assert.equal(viewer.handleUserPlay(0, 'lobby').scope, 'blocked');
    assert.equal(viewer.handleUserPlay(0, 'preparing').scope, 'blocked');
    assert.equal(viewer.handleUserPlay(0, 'paused').scope, 'blocked');
    assert.equal(viewer.handleUserPlay(0, 'buffering').scope, 'blocked');
    assert.equal(sent.length, 0);
    assert.equal(viewer.handleUserPlay(0, 'playing').scope, 'localResync');

    // Host play in lobby triggers 'start'
    const hostSent = [];
    const host = new ViewerController({
        isHost: true,
        onRoomCommand: (type, payload) => hostSent.push({ type, payload }),
    });
    assert.equal(host.handleUserPlay(0, 'lobby').scope, 'room');
    assert.deepEqual(hostSent.map((s) => s.type), ['start']);

    // Viewer play keys are blocked in lobby/paused/preparing and allowed when room is playing or in inputs
    assert.equal(isBlockedViewerPlayKey({ key: ' ' }, 'lobby'), true);
    assert.equal(isBlockedViewerPlayKey({ key: 'k' }, 'lobby'), true);
    assert.equal(isBlockedViewerPlayKey({ key: 'MediaPlay' }, 'paused'), true);
    assert.equal(isBlockedViewerPlayKey({ key: ' ' }, 'preparing'), true);
    assert.equal(isBlockedViewerPlayKey({ key: ' ' }, 'playing'), false);
    assert.equal(isBlockedViewerPlayKey({ key: ' ' }, 'lobby', false), true);
    assert.equal(isBlockedViewerPlayKey({ key: ' ', target: { tagName: 'INPUT' } }, 'lobby'), false);
});

test('Skip intro button and segment fetches are only available for the group host', () => {
    const activeRoom = { state: 'playing', currentItem: { itemId: 'ep1' } };

    // Only group host (or solo user not in a room) can see Skip Intro
    assert.equal(canShowSkipIntro(null, false), true);
    assert.equal(canShowSkipIntro(activeRoom, true), true);
    assert.equal(canShowSkipIntro(activeRoom, false), false);

    // MediaSegments / Intro Skipper fetch URL detection
    assert.equal(isSkipSegmentFetchUrl('https://jf.example/MediaSegments/abc123?IncludeSegmentTypes=Intro'), true);
    assert.equal(isSkipSegmentFetchUrl('/Episode/abc123/IntroSkipperSegments'), true);
    assert.equal(isSkipSegmentFetchUrl('/Episode/abc123/IntroTimestamps?api_key=xyz'), true);
    assert.equal(isSkipSegmentFetchUrl('/Sessions/Playing/Progress'), false);
    assert.equal(isSkipSegmentFetchUrl('/Items/abc123/PlaybackInfo'), false);
});
