// duel-client.js — 1v1 Competitive Duel client for SmarTokPlay: EduGames Web
// ─────────────────────────────────────────────────────────────────────────────
// Phase 3A: Solo-vs-1v1 entry point, matchmaking radar, VS intro, live top HUD
// (tug-of-war progress), and the match-result overlay.
//
// Talks to the backend duel engine (services/duelEngine.js):
//   REST  GET /api/duels/profile            — ELO / tier / streak pill
//   Socket duel_queue_join / duel_queue_leave / duel_state / duel_result /
//          duel_rematch  +  duel_matched / duel_state / duel_completed / ...
// The game iframe receives ?mode=duel&seed=…&matchUuid=… and reports back
// DUEL_READY / DUEL_PROGRESS / DUEL_RESULT via postMessage (duel-bridge.js).
// Solo mode is untouched — everything here only activates on ⚔️ Duel taps.
// ─────────────────────────────────────────────────────────────────────────────
(function () {
    'use strict';

    var API_BASE = 'https://smartok-backend.onrender.com';
    var SOCKET_URL = API_BASE;
    var TOKEN_KEY = 'userToken';
    var USER_KEY = 'userData';
    var IFRAME_ID = 'player-frame';
    var PLAYER_OVERLAY_ID = 'player-overlay';

    /* ── State ── */
    var socket = null;
    var socketHandlersBound = false;
    var profile = null;          // {elo, tier, wins, losses, draws, winStreak, bestWinStreak}
    var activeDuel = null;       // {matchUuid, gameId, game, mySide:'a'|'b', oppSide, myScore, oppScore, role, startedAt, resultSent}
    var queuedGameId = null;
    var radarTimer = null;
    var hudTimer = null;
    var els = {};

    /* ── Small helpers ── */
    function $(id) { return document.getElementById(id); }
    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function getToken() { try { return localStorage.getItem(TOKEN_KEY); } catch (e) { return null; } }
    function getUser() {
        try { return JSON.parse(localStorage.getItem(USER_KEY) || 'null'); } catch (e) { return null; }
    }
    function toast(msg) {
        if (typeof window.toast === 'function') { window.toast(msg); return; }
        var t = $('toast');
        if (t) { t.textContent = msg; t.style.display = 'block'; setTimeout(function () { t.style.display = 'none'; }, 2600); }
    }
    function tr(key) { return (typeof window.tr === 'function') ? window.tr(key) : key; }

    /* ── DOM construction (built once, lazily) ── */
    function ensureDom() {
        if (els.root) return els;
        var root = document.createElement('div');
        root.id = 'duel-root';
        root.innerHTML =
            // Matchmaking radar overlay
            '<div id="duel-radar" class="duel-overlay" style="display:none">' +
              '<div class="duel-card duel-radar-card">' +
                '<div class="duel-radar-ring"><div class="duel-radar-core">⚔️</div></div>' +
                '<div class="duel-radar-title">Searching for opponent…</div>' +
                '<div class="duel-radar-sub" id="duel-radar-sub">1v1 Ranked Duel</div>' +
                '<div class="duel-radar-time" id="duel-radar-time">0s</div>' +
                '<button class="duel-btn duel-btn-ghost" id="duel-radar-cancel">Cancel</button>' +
              '</div>' +
            '</div>' +
            // VS intro card
            '<div id="duel-vs" class="duel-overlay" style="display:none">' +
              '<div class="duel-card duel-vs-card">' +
                '<div class="duel-vs-side" id="duel-vs-me"></div>' +
                '<div class="duel-vs-bolt">VS</div>' +
                '<div class="duel-vs-side" id="duel-vs-opp"></div>' +
              '</div>' +
            '</div>' +
            // Live HUD bar — inserted before the iframe inside the player overlay
            '<div id="duel-hud" style="display:none">' +
              '<div class="duel-hud-side duel-hud-me">' +
                '<img class="duel-hud-avatar" id="duel-hud-my-avatar" alt="">' +
                '<div class="duel-hud-meta"><div class="duel-hud-name" id="duel-hud-my-name"></div>' +
                '<div class="duel-hud-score" id="duel-hud-my-score">0</div></div>' +
              '</div>' +
              '<div class="duel-hud-center">' +
                '<div class="duel-tug"><div class="duel-tug-fill" id="duel-tug-fill"></div>' +
                '<div class="duel-tug-line"></div></div>' +
                '<div class="duel-hud-timer" id="duel-hud-timer">0:00</div>' +
              '</div>' +
              '<div class="duel-hud-side duel-hud-opp">' +
                '<div class="duel-hud-meta"><div class="duel-hud-name" id="duel-hud-opp-name"></div>' +
                '<div class="duel-hud-score" id="duel-hud-opp-score">0</div></div>' +
                '<img class="duel-hud-avatar" id="duel-hud-opp-avatar" alt=""></div>' +
              '</div>' +
            '</div>' +
            // Match result overlay
            '<div id="duel-result" class="duel-overlay" style="display:none">' +
              '<div class="duel-card duel-result-card">' +
                '<div class="duel-result-outcome" id="duel-result-outcome">VICTORY</div>' +
                '<div class="duel-result-score" id="duel-result-score"></div>' +
                '<div class="duel-result-elo" id="duel-result-elo"></div>' +
                '<div class="duel-result-streak" id="duel-result-streak"></div>' +
                '<div class="duel-result-btns">' +
                  '<button class="duel-btn duel-btn-primary" id="duel-result-again">Play Again (1v1)</button>' +
                  '<button class="duel-btn duel-btn-ghost" id="duel-result-close">Close</button>' +
                '</div>' +
              '</div>' +
            '</div>';
        document.body.appendChild(root);
        els = {
            root: root,
            radar: $('duel-radar'), radarSub: $('duel-radar-sub'), radarTime: $('duel-radar-time'),
            vs: $('duel-vs'), vsMe: $('duel-vs-me'), vsOpp: $('duel-vs-opp'),
            hud: $('duel-hud'), myAvatar: $('duel-hud-my-avatar'), myName: $('duel-hud-my-name'),
            myScore: $('duel-hud-my-score'), oppName: $('duel-hud-opp-name'),
            oppScore: $('duel-hud-opp-score'), oppAvatar: $('duel-hud-opp-avatar'),
            tugFill: $('duel-tug-fill'), hudTimer: $('duel-hud-timer'),
            result: $('duel-result'), outcome: $('duel-result-outcome'),
            rScore: $('duel-result-score'), rElo: $('duel-result-elo'), rStreak: $('duel-result-streak'),
        };
        $('duel-radar-cancel').addEventListener('click', cancelQueue);
        $('duel-result-again').addEventListener('click', rematch);
        $('duel-result-close').addEventListener('click', closeResultAndExit);
        return els;
    }

    function avatarHtml(user, cls) {
        var url = user && (user.avatar_url || user.avatar);
        if (url) return '<img class="' + cls + '" src="' + esc(url) + '" alt="">';
        var name = (user && (user.username || user.name)) || '?';
        return '<div class="' + cls + ' duel-avatar-fallback">' + esc(String(name).slice(0, 1).toUpperCase()) + '</div>';
    }

    /* ── Profile pill ── */
    function refreshProfilePill() {
        document.querySelectorAll('.card-duel').forEach(function (btn) {
            if (profile) {
                btn.innerHTML = '⚔️ <span class="card-duel-elo">' + profile.elo + '</span>';
                btn.title = profile.tier + ' · ' + profile.elo + ' ELO · ' + (profile.winStreak || 0) + ' win streak';
            } else {
                btn.innerHTML = '⚔️';
                btn.title = '1v1 Ranked Duel';
            }
        });
    }

    async function fetchProfile() {
        try {
            var res = await fetch(API_BASE + '/api/duels/profile', {
                headers: { 'Authorization': 'Bearer ' + getToken() }
            });
            var data = await res.json();
            if (data && data.success && data.profile) {
                profile = data.profile;
                refreshProfilePill();
            }
        } catch (e) { /* offline — duel still works with defaults */ }
    }

    /* ── Socket lifecycle ── */
    function ensureSocket() {
        if (socket && socket.connected) return Promise.resolve(socket);
        return new Promise(function (resolve, reject) {
            try {
                socket = io(SOCKET_URL, {
                    transports: ['websocket'],
                    auth: { token: getToken() },
                    reconnection: true,
                    reconnectionAttempts: 5,
                    reconnectionDelay: 1000
                });
            } catch (e) { reject(e); return; }
            var done = false;
            socket.once('connect', function () {
                if (done) return; done = true;
                var u = getUser();
                socket.emit('user_connect', { userId: u && u.id ? String(u.id) : '', token: getToken() });
                bindSocketHandlers();
                resolve(socket);
            });
            socket.once('connect_error', function (err) {
                if (done) return; done = true;
                reject(err);
            });
        });
    }

    function bindSocketHandlers() {
        if (socketHandlersBound || !socket) return;
        socketHandlersBound = true;
        socket.on('duel_queue_status', onQueueStatus);
        socket.on('duel_matched', onMatched);
        socket.on('duel_state', onOpponentState);
        socket.on('duel_waiting_opponent', function () { setWaiting(true); });
        socket.on('duel_completed', onCompleted);
        socket.on('duel_forfeit', onForfeit);
        socket.on('duel_abandoned', onAbandoned);
        socket.on('duel_rematch_request', onRematchRequest);
        socket.on('duel_error', function (d) { toast('Duel error: ' + (d && (d.message || d.reason) || 'unknown')); });
    }

    function unbindSocketHandlers() {
        if (!socket) return;
        ['duel_queue_status', 'duel_matched', 'duel_state', 'duel_waiting_opponent',
         'duel_completed', 'duel_forfeit', 'duel_abandoned', 'duel_rematch_request',
         'duel_error'].forEach(function (ev) { socket.off(ev); });
        socketHandlersBound = false;
    }

    /* ── Queue / radar ── */
    function showRadar(game) {
        ensureDom();
        els.radar.style.display = 'flex';
        els.radarSub.textContent = (game && game.title ? game.title + ' · ' : '') + '1v1 Ranked';
        var t0 = Date.now();
        els.radarTime.textContent = '0s';
        clearInterval(radarTimer);
        radarTimer = setInterval(function () {
            els.radarTime.textContent = Math.floor((Date.now() - t0) / 1000) + 's';
        }, 500);
        // Failsafe: never leave the user stuck if the socket drops silently.
        setTimeout(function () {
            if (queuedGameId && els.radar.style.display !== 'none') cancelQueue();
        }, 45000);
    }

    function hideRadar() {
        clearInterval(radarTimer);
        if (els.radar) els.radar.style.display = 'none';
    }

    function cancelQueue() {
        if (socket && socket.connected) socket.emit('duel_queue_leave');
        queuedGameId = null;
        hideRadar();
    }

    function onQueueStatus(d) {
        if (!d) return;
        if (d.state === 'ghost_opponent') els.radarSub.textContent = 'Finding a recorded rival…';
        else if (d.state === 'bot_opponent') els.radarSub.textContent = 'Training against AI rival…';
    }

    /* ── VS intro ── */
    function showVsCard(match, done) {
        ensureDom();
        var me = getUser() || {};
        var myName = (match.you && match.you.username) || me.username || me.name || 'You';
        var myElo = (match.you && match.you.elo) || (profile && profile.elo) || 1000;
        var myTier = profile ? profile.tier : '';
        els.vsMe.innerHTML =
            avatarHtml({ avatar_url: me.avatar_url || me.avatar, username: myName }, 'duel-vs-avatar') +
            '<div class="duel-vs-name">' + esc(myName) + '</div>' +
            '<div class="duel-vs-elo">' + myElo + ' ELO' + (myTier ? ' · ' + esc(myTier) : '') + '</div>';

        var opp = match.opponent || {};
        var oppName = opp.username || opp.botName || 'Rival';
        var oppElo = opp.elo || 1000;
        els.vsOpp.innerHTML =
            avatarHtml({ avatar_url: opp.avatar, username: oppName }, 'duel-vs-avatar') +
            '<div class="duel-vs-name">' + esc(oppName) + '</div>' +
            '<div class="duel-vs-elo">' + oppElo + ' ELO' + (match.opponentType ? ' · ' + esc(match.opponentType === 'bot' ? 'AI' : match.opponentType) : '') + '</div>';

        els.vs.style.display = 'flex';
        setTimeout(function () {
            els.vs.style.display = 'none';
            if (done) done();
        }, 2000);
    }

    /* ── HUD ── */
    function fmtTime(ms) {
        var s = Math.max(0, Math.floor(ms / 1000));
        return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    }

    function showHud(match) {
        ensureDom();
        var me = getUser() || {};
        var overlay = $(PLAYER_OVERLAY_ID);
        // Insert the HUD as a real bar between the player bar and the iframe so
        // it never overlaps game controls.
        var frame = $(IFRAME_ID);
        if (frame && frame.parentNode && els.hud.parentNode !== frame.parentNode) {
            frame.parentNode.insertBefore(els.hud, frame);
        } else if (overlay && els.hud.parentNode !== overlay) {
            overlay.appendChild(els.hud);
        }
        els.hud.style.display = 'flex';

        var myName = (match.you && match.you.username) || me.username || me.name || 'You';
        els.myName.textContent = myName;
        els.myAvatar.outerHTML = avatarHtml({ avatar_url: me.avatar_url || me.avatar, username: myName }, 'duel-hud-avatar')
            .replace('class="duel-hud-avatar"', 'class="duel-hud-avatar" id="duel-hud-my-avatar"');
        els.myAvatar = $('duel-hud-my-avatar');

        var opp = match.opponent || {};
        var oppName = opp.username || opp.botName || 'Rival';
        els.oppName.textContent = oppName;
        els.oppAvatar.outerHTML = avatarHtml({ avatar_url: opp.avatar, username: oppName }, 'duel-hud-avatar')
            .replace('class="duel-hud-avatar"', 'class="duel-hud-avatar" id="duel-hud-opp-avatar"');
        els.oppAvatar = $('duel-hud-opp-avatar');

        activeDuel.myScore = 0;
        activeDuel.oppScore = 0;
        activeDuel.startedAt = Date.now();
        els.myScore.textContent = '0';
        els.oppScore.textContent = '0';
        els.tugFill.style.width = '50%';
        els.hudTimer.textContent = '0:00';

        clearInterval(hudTimer);
        hudTimer = setInterval(function () {
            if (!activeDuel) { clearInterval(hudTimer); return; }
            els.hudTimer.textContent = fmtTime(Date.now() - activeDuel.startedAt);
        }, 500);
        updateTugBar();
    }

    function hideHud() {
        clearInterval(hudTimer);
        if (els.hud) els.hud.style.display = 'none';
    }

    function updateTugBar() {
        if (!activeDuel) return;
        var total = activeDuel.myScore + activeDuel.oppScore;
        var pct = total <= 0 ? 50 : Math.max(4, Math.min(96, (activeDuel.myScore / total) * 100));
        els.tugFill.style.width = pct + '%';
        els.tugFill.classList.toggle('duel-tug-leading', activeDuel.myScore > activeDuel.oppScore);
        els.tugFill.classList.toggle('duel-tug-trailing', activeDuel.myScore < activeDuel.oppScore);
        els.tugFill.classList.toggle('duel-tug-even', activeDuel.myScore === activeDuel.oppScore);
    }

    function setWaiting(waiting) {
        if (!els.hudTimer) return;
        els.hudTimer.textContent = waiting ? 'waiting…' : fmtTime(activeDuel ? Date.now() - activeDuel.startedAt : 0);
    }

    /* ── Game URL with duel params ── */
    function buildDuelUrl(game, match) {
        var base;
        try {
            if (typeof window.buildGameUrl === 'function') {
                base = window.buildGameUrl(game, true);
            } else {
                base = game.url;
            }
        } catch (e) { base = game.url; }
        var url = new URL(base, window.location.href);
        url.searchParams.set('mode', 'duel');
        url.searchParams.set('seed', encodeURIComponent(match.seed || ''));
        url.searchParams.set('matchUuid', encodeURIComponent(match.matchUuid || ''));
        return url.toString();
    }

    /* ── Matchmaking entry ── */
    async function startDuel(game) {
        if (!game || !game.id) return;
        ensureDom();

        // Ranked duels require a real account — guests get the login modal.
        if (!getToken() || !getUser()) {
            toast('Sign in to play 1v1 Ranked Duels');
            if (typeof window.openAuthModal === 'function') window.openAuthModal();
            return;
        }

        // Open the player overlay in solo-chrome first (title + back button);
        // the iframe stays blank until the VS card finishes.
        if (typeof window.openPlayer === 'function') {
            // openPlayer sets the iframe to the solo URL — we override it after
            // matchmaking. To avoid a wasted solo load, open chrome manually:
            openPlayerChromeOnly(game);
        }

        if (!profile) await fetchProfile();

        try {
            await ensureSocket();
        } catch (e) {
            toast('Realtime connection failed — try again');
            return;
        }

        queuedGameId = game.id;
        showRadar(game);
        socket.emit('duel_queue_join', { gameId: game.id });
        activePendingGame = game;
    }

    var activePendingGame = null;

    // Mirrors openPlayer()'s chrome (overlay + title + fav sync + play stats)
    // without assigning the iframe a solo URL — the duel URL is set after
    // matchmaking. `activeGame` is app.js's top-level let binding, shared
    // across classic scripts.
    function openPlayerChromeOnly(game) {
        var overlay = $(PLAYER_OVERLAY_ID);
        if (!overlay) return;
        try { activeGame = game; } catch (e) { /* binding unavailable */ }
        try { if (typeof recordGamePlay === 'function') recordGamePlay(game.id); } catch (e) {}
        document.getElementById('player-title').textContent = game.title;
        if (typeof syncPlayerFavButton === 'function') syncPlayerFavButton();
        if (typeof showBackToGames === 'function') showBackToGames();
        overlay.style.display = 'flex';
        document.body.style.overflow = 'hidden';
        var frame = $(IFRAME_ID);
        if (frame) frame.src = 'about:blank';
    }

    /* ── Socket event handlers ── */
    function onMatched(match) {
        hideRadar();
        queuedGameId = null;
        var game = activePendingGame;
        activePendingGame = null;
        if (!game) return;

        var mySide = match.role === 'b' ? 'b' : 'a';
        activeDuel = {
            matchUuid: match.matchUuid,
            gameId: match.gameId || game.id,
            game: game,
            role: mySide,
            oppSide: mySide === 'a' ? 'b' : 'a',
            myScore: 0, oppScore: 0,
            startedAt: 0, resultSent: false,
            opponentType: match.opponentType || 'live',
        };

        showVsCard(match, function () {
            var frame = $(IFRAME_ID);
            if (frame) frame.src = buildDuelUrl(game, match);
            showHud(match);
        });
    }

    var lastStateEmit = 0;
    function onGameMessage(payload) {
        if (!payload || typeof payload !== 'object' || !activeDuel) return;
        if (payload.matchUuid && payload.matchUuid !== activeDuel.matchUuid) return;
        var type = payload.type;
        if (type === 'DUEL_READY') {
            // iframe bridge is alive — nothing to do yet
        } else if (type === 'DUEL_PROGRESS') {
            var score = Math.max(0, Math.round(Number(payload.score) || 0));
            activeDuel.myScore = score;
            els.myScore.textContent = String(score);
            updateTugBar();
            // Relay to the opponent (throttled — the bridge already caps at 4/s).
            var now = Date.now();
            if (now - lastStateEmit >= 200 && socket && socket.connected) {
                lastStateEmit = now;
                socket.emit('duel_state', {
                    matchUuid: activeDuel.matchUuid,
                    score: score,
                    level: payload.level || 0,
                    progress: payload.elapsedMs || 0
                });
            }
        } else if (type === 'DUEL_RESULT') {
            if (activeDuel.resultSent) return;
            activeDuel.resultSent = true;
            setWaiting(true);
            if (socket && socket.connected) {
                socket.emit('duel_result', {
                    matchUuid: activeDuel.matchUuid,
                    score: Math.max(0, Math.round(Number(payload.score) || activeDuel.myScore || 0)),
                    durationMs: payload.durationMs || (activeDuel.startedAt ? Date.now() - activeDuel.startedAt : 0),
                    timeline: Array.isArray(payload.timeline) ? payload.timeline : []
                });
            }
        }
    }

    function onOpponentState(d) {
        if (!activeDuel || !d || d.matchUuid !== activeDuel.matchUuid) return;
        if (d.side !== activeDuel.oppSide) return;
        activeDuel.oppScore = Math.max(0, Math.round(Number(d.score) || 0));
        els.oppScore.textContent = String(activeDuel.oppScore);
        setWaiting(false);
        updateTugBar();
    }

    async function onCompleted(d) {
        if (!activeDuel || !d || d.matchUuid !== activeDuel.matchUuid) return;
        var mySideLetter = activeDuel.role; // 'a' | 'b'
        var myScore = mySideLetter === 'a' ? (d.scores ? d.scores.a : 0) : (d.scores ? d.scores.b : 0);
        var oppScore = mySideLetter === 'a' ? (d.scores ? d.scores.b : 0) : (d.scores ? d.scores.a : 0);
        var outcome = d.winnerSide === 'draw' ? 'draw' : (d.winnerSide === mySideLetter ? 'win' : 'loss');
        var eloDelta = d.eloDelta != null ? d.eloDelta : null;
        if (mySideLetter === 'b' && eloDelta != null) eloDelta = -eloDelta; // stored as player-A delta
        var prevElo = profile ? profile.elo : null;

        // Refetch profile for the fresh streak/ELO after the update.
        var fresh = null;
        try {
            var res = await fetch(API_BASE + '/api/duels/profile', { headers: { 'Authorization': 'Bearer ' + getToken() } });
            var data = await res.json();
            if (data && data.success && data.profile) { fresh = data.profile; profile = data.profile; refreshProfilePill(); }
        } catch (e) { /* keep stale profile */ }
        // K-factor depends on each player's own ELO, so side deltas aren't
        // exact negations — prefer the authoritative profile diff.
        if (fresh && prevElo != null) eloDelta = fresh.elo - prevElo;

        els.outcome.textContent = outcome === 'win' ? '🏆 VICTORY' : outcome === 'draw' ? '🤝 DRAW' : '💀 DEFEAT';
        els.outcome.className = 'duel-result-outcome ' + (outcome === 'win' ? 'duel-out-win' : outcome === 'draw' ? 'duel-out-draw' : 'duel-out-loss');
        els.rScore.textContent = (myScore || 0) + ' — ' + (oppScore || 0);
        els.rElo.innerHTML = eloDelta == null ? '' :
            '<span class="' + (eloDelta >= 0 ? 'duel-elo-pos' : 'duel-elo-neg') + '">' + (eloDelta >= 0 ? '+' : '') + eloDelta + ' ELO</span>' +
            (fresh ? ' · ' + fresh.elo + ' ELO · ' + esc(fresh.tier) : '');
        els.rStreak.textContent = fresh ? 'Win streak: ' + (fresh.winStreak || 0) : '';
        els.result.style.display = 'flex';
        els.hudTimer && (els.hudTimer.textContent = outcome === 'win' ? 'won' : outcome === 'draw' ? 'draw' : 'lost');
        activeDuel.completed = true;
    }

    function onForfeit(d) {
        if (!activeDuel || !d || d.matchUuid !== activeDuel.matchUuid) return;
        toast('Opponent disconnected — duel forfeited');
    }

    function onAbandoned() {
        toast('Duel abandoned');
        activeDuel = null;
        hideHud();
    }

    function onRematchRequest() {
        toast('Opponent wants a rematch — tap ⚔️ to queue again');
    }

    /* ── Result overlay actions ── */
    function rematch() {
        var game = activeDuel && activeDuel.game;
        els.result.style.display = 'none';
        activeDuel = null;
        hideHud();
        if (game) startDuel(game);
    }

    function closeResultAndExit() {
        els.result.style.display = 'none';
        cleanup({ exitPlayer: true });
    }

    /* ── Cleanup ── */
    function cleanup(opts) {
        opts = opts || {};
        if (queuedGameId && socket && socket.connected) {
            socket.emit('duel_queue_leave');
        }
        queuedGameId = null;
        activePendingGame = null;
        hideRadar();
        hideHud();
        if (els.result) els.result.style.display = 'none';
        activeDuel = null;
        unbindSocketHandlers();
        if (opts.exitPlayer && typeof window.closePlayer === 'function') {
            // Defer so our own teardown doesn't recurse into cleanup.
            setTimeout(function () { window.closePlayer(); }, 0);
        }
    }

    // Called by the portal when the game iframe reloads (language switch) —
    // a duel URL would lose its match context, so drop back to solo chrome.
    function onGameReload() {
        if (activeDuel || queuedGameId) cleanup();
    }

    /* ── Public API ── */
    window.DuelClient = {
        startDuel: startDuel,
        handleGameMessage: onGameMessage,
        cleanup: cleanup,
        onGameReload: onGameReload,
        refreshProfilePill: refreshProfilePill,
        fetchProfile: fetchProfile,
        getProfile: function () { return profile; }
    };
    refreshProfilePill();
    fetchProfile(); // warm the ELO pill for card badges
})();
