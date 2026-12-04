import test from 'node:test';
import assert from 'node:assert/strict';

import '../Jellyfin.Plugin.BetterGroup/Web/better-group.js';

const {
    ClockSync,
    MediaClock,
    computePlaybackRate,
    chooseSyncAction,
    isBlockedViewerSeekKey,
    ViewerController,
} = globalThis.__betterGroupCore;

test('ClockSync selects minimum-RTT sample to reject asymmetric jitter spikes', () => {
    const sync = new ClockSync(8);
    // True server offset is +500 ms. Sample 2 is clean (RTT 10ms); Sample 1 & 3 have huge downlink/uplink spikes.
    sync.recordSample(1000, 1505, 1505, 1210); // +100ms uplink spike, +110ms downlink? offset = (505+295)/2 = 400, rtt=210
    sync.recordSample(2000, 2505, 2505, 2010); // clean 10ms RTT => offset = 500
    sync.recordSample(3000, 3900, 3900, 3020); // asymmetric spike => offset = 890, rtt=20? wait rtt=20 vs rtt=10

    assert.equal(sync.bestRttMs, 10);
    assert.equal(sync.offsetMs, 500);
    assert.equal(sync.serverNow(4000), 4500);
});

test('MediaClock calibrates HLS transcode StartTimeTicks and PositionTicks accurately', () => {
    const mc = new MediaClock();
    const itemId = 'item-123';
    // HLS transcode starts at 300s (3,000,000,000 ticks)
    mc.calibrateFromHlsUrl('/Videos/item-123/master.m3u8?StartTimeTicks=3000000000', itemId);
    assert.equal(mc.playMethod, 'Transcode');
    assert.equal(mc.offsetMs, 300_000);
    assert.equal(mc.getMediaTimeMs({ currentTime: 12.5 }), 312_500);
    assert.equal(mc.toVideoTimeSec(315_000), 15);

    // FFmpeg -noaccurate_seek snap reported via /Sessions/Playing/Progress (PositionTicks = 314s while video.currentTime = 12s)
    mc.calibrateFromTicks(3_140_000_000, 12.0, 'Transcode', itemId);
    assert.equal(mc.offsetMs, 302_000);
    assert.equal(mc.getMediaTimeMs({ currentTime: 12.0 }), 314_000);
});

test('Tier 1 playbackRate slewing converges +/-2.4s drift to <20ms with ZERO seeks', () => {
    for (const initialDriftMs of [2400, -1800]) {
        let hostPosMs = 60_000;
        let peerPosMs = 60_000 - initialDriftMs;
        let serverNowMs = 100_000;
        let seeks = 0;

        const room = {
            state: 'playing',
            currentItem: { itemId: 'movie-1' },
            anchorPositionMs: 60_000,
            anchorServerTimeMs: 100_000,
            playbackSpeed: 1.0,
        };

        // Simulate 55 seconds in 250ms control ticks
        for (let step = 0; step < 220; step++) {
            const decision = chooseSyncAction({
                room,
                serverNowMs,
                mediaTimeMs: peerPosMs,
                playMethod: 'Transcode',
                maxDriftDirectMs: 3500,
                maxDriftTranscodeMs: 5000,
                isPaused: false,
            });
            assert.notEqual(decision.action, 'fastSeek');
            assert.notEqual(decision.action, 'hardSeek');
            if (decision.action === 'fastSeek' || decision.action === 'hardSeek') seeks++;

            const rate = decision.rate ?? 1.0;
            serverNowMs += 250;
            hostPosMs += 250;
            peerPosMs += 250 * rate;
        }

        const finalDrift = Math.abs(hostPosMs - peerPosMs);
        assert.equal(seeks, 0);
        assert.ok(finalDrift <= 20, `Expected <=20ms drift, got ${finalDrift}ms`);
    }
    assert.equal(computePlaybackRate(15, 3500), 1.0);
});

test('Tier 2 in-buffer fastSeek vs Tier 3 unbuffered hardSeek routing respects cooldown', () => {
    const room = {
        state: 'playing',
        currentItem: { itemId: 'movie-1' },
        anchorPositionMs: 120_000,
        anchorServerTimeMs: 10_000,
        playbackSpeed: 1.0,
    };

    // Buffered [100s..150s] -> Tier 2 fastSeek
    const fast = chooseSyncAction({
        room,
        serverNowMs: 10_000,
        mediaTimeMs: 105_000, // 15s behind
        playMethod: 'DirectPlay',
        bufferedRanges: [{ start: 100, end: 150 }],
        lastHardSeekAtMs: 0,
        localNowMs: 50_000,
        isPaused: false,
    });
    assert.equal(fast.action, 'fastSeek');
    assert.equal(fast.targetVideoSec, 120);

    // Unbuffered -> Tier 3 hardSeek when outside cooldown
    const hard = chooseSyncAction({
        room,
        serverNowMs: 10_000,
        mediaTimeMs: 10_000, // 110s behind
        playMethod: 'Transcode',
        bufferedRanges: [{ start: 5, end: 25 }],
        lastHardSeekAtMs: 0,
        localNowMs: 50_000,
        isPaused: false,
    });
    assert.equal(hard.action, 'hardSeek');

    // Within 4,000ms cooldown -> avoids repeat FFmpeg restart
    const cooled = chooseSyncAction({
        room,
        serverNowMs: 10_000,
        mediaTimeMs: 10_000,
        playMethod: 'Transcode',
        bufferedRanges: [{ start: 5, end: 25 }],
        lastHardSeekAtMs: 48_000,
        localNowMs: 50_000,
        isPaused: false,
    });
    assert.equal(cooled.action, 'slew');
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
    assert.equal(sent.length, 0); // Room is NEVER paused by a viewer
    assert.deepEqual(detachedStates, [true]);

    // While detached, sync engine keeps local player paused without dragging back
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

    // Viewer hits Play -> clears detachedLocal and immediately catches up to live (60_000 ms)
    const playRes = ctrl.handleUserPlay(45_000);
    assert.equal(playRes.scope, 'localResync');
    assert.equal(ctrl.detachedLocal, false);
    assert.deepEqual(detachedStates, [true, false]);

    const catchUp = chooseSyncAction({
        room,
        serverNowMs: 25_000,
        mediaTimeMs: 45_000,
        playMethod: 'DirectPlay',
        bufferedRanges: [{ start: 0, end: 90 }],
        detachedLocal: false,
        isPaused: false,
    });
    assert.equal(catchUp.action, 'fastSeek');
    assert.equal(catchUp.targetMs, 60_000);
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

    // Seek hotkeys blocked for viewers
    assert.equal(isBlockedViewerSeekKey({ key: 'ArrowLeft' }), true);
    assert.equal(isBlockedViewerSeekKey({ key: 'ArrowRight' }), true);
    assert.equal(isBlockedViewerSeekKey({ key: 'l' }), true);
    assert.equal(isBlockedViewerSeekKey({ key: 'j' }), true);
    assert.equal(isBlockedViewerSeekKey({ key: '5' }), true);
    assert.equal(isBlockedViewerSeekKey({ key: 'N', shiftKey: true }), true);

    // Non-seek keys (local pause, volume, mute, fullscreen, captions) remain allowed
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

    // Host paused locally while awaiting server pause ack -> sync loop MUST NOT unpause Host
    const hostPaused = chooseSyncAction({
        room: playingRoom,
        serverNowMs: 10_200,
        mediaTimeMs: 30_000,
        isHost: true,
        isPaused: true,
    });
    assert.equal(hostPaused.action, 'none');

    // Host dragging scrubber -> sync loop MUST NOT snap Host back
    const hostScrubbing = chooseSyncAction({
        room: playingRoom,
        serverNowMs: 12_000,
        mediaTimeMs: 180_000,
        isHost: true,
        isPaused: false,
        hostScrubbing: true,
    });
    assert.equal(hostScrubbing.action, 'none');

    // Host drifted >600ms from server anchor -> re-anchors server to Host instead of seeking Host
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
