// duel-client.js — 1v1 Competitive Duel client for SmarTokPlay: EduGames Web
// ─────────────────────────────────────────────────────────────────────────────
// Phase 3A: Solo-vs-1v1 entry point, matchmaking radar, VS intro, live top HUD
// (tug-of-war progress), and the match-result overlay.
//
// Talks to the backend duel engine (services/duelEngine.js):
//   REST  GET /api/duels/profile            — RP / tier / streak pill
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
    // Cancel-safe matchmaking: searchSeq increments on every join/leave so a
    // late duel_matched from a cancelled (or superseded) search is ignored.
    var searchSeq = 0;
    var isSearching = false;
    var pendingSeq = 0;
    var goBurstTimers = []; // DUEL_GO retry burst after duel_start
    var radarTimer = null;
    var hudTimer = null;
    var vsTimer = null;
    var duelChannel = null;          // BroadcastChannel fallback for DUEL_* frames
    var resultFallbackTimer = null; // 4s local-comparison fallback if duel_completed stalls
    var sdTimer = null;             // 250ms Sudden Death countdown ticker
    var sdWatchdog = null;          // re-emits duel_result if duel_completed is missed past endsAt
    var bridgeBound = false;        // window 'message' listener is bound once
    var els = {};

    /* ── Duel-eligible games & localized labels ──
       Non-competitive sandbox/drawing hubs and multi-minigame titles can
       NEVER be queued for 1v1 — mirrored by DUEL_EXCLUDED_GAMES in
       SmarTokBackend/services/duelEngine.js. 'random' is the quick-match
       sentinel resolved server-side to one deterministic game. */
    var DUEL_EXCLUDED_GAMES = {
        'pixel-painter': true,
        'bio-mind': true, 'brain-spark': true, 'chrono-mind': true,
        'cine-mind': true, 'cosmo-mind': true, 'geo-mind': true,
        'lexi-mind': true, 'muse-mind': true, 'mythos-mind': true,
        'nova-mind': true, 'synapse-logic': true, 'tech-mind': true,
        'word-savior': true
    };
    window.DUEL_EXCLUDED_GAMES = DUEL_EXCLUDED_GAMES;
    window.duelIsDuelable = function (gameId) { return !DUEL_EXCLUDED_GAMES[String(gameId || '')]; };
    function isDuelable(gameId) { return window.duelIsDuelable(gameId); }
    function uiLang() {
        try { return (typeof currentLang !== 'undefined' && currentLang) || 'en'; } catch (e) { return 'en'; }
    }
    var DUEL_BTN_LABELS = {
        es: '⚔️ Duelo', de: '⚔️ Duell', pt: '⚔️ Duelo', fr: '⚔️ Duel',
        it: '⚔️ Duello', ru: '⚔️ ', uk: '⚔️ ', pl: '⚔️ Pojedynek',
        nl: '⚔️ Duel', ro: '⚔️ Duel', tr: '⚔️ Düello', ar: '⚔️ مبارزة',
        ja: '⚔️ デュエル', ko: '⚔️ 듀얼', zh: '⚔️ 对决', hi: '⚔️ द्वंद्व',
        el: '⚔️ Μονομαχία', id: '⚔️ Duel', vi: '⚔️ Đấu', th: '⚔️ ดูเอล'
    };
    function duelBtnLabel() { return DUEL_BTN_LABELS[uiLang()] || '⚔️ Duel'; }
    var RANDOM_DUEL_LABELS = {
        es: '🎲 Duelo Aleatorio', de: '🎲 Zufallsduell', pt: '🎲 Duelo Aleatório',
        fr: '🎲 Duel aléatoire', it: '🎲 Duello casuale', ru: '🎲  ',
        uk: '🎲  ', pl: '🎲 Losowy pojedynek', nl: '🎲 Willekeurig duel',
        ro: '🎲 Duel aleatoriu', tr: '🎲 Rastgele düello', ar: '🎲 مبارزة عشوائية',
        ja: '🎲 ランダムデュエル', ko: '🎲 랜덤 듀얼', zh: '🎲 随机对决',
        hi: '🎲 यादृच्छिक द्वंद्व', el: '🎲 Τυχαία μονομαχία', id: '🎲 Duel acak',
        vi: '🎲 Đấu ngẫu nhiên', th: '🎲 ดูเอลสุ่ม'
    };
    function randomDuelLabel() { return RANDOM_DUEL_LABELS[uiLang()] || '🎲 Random Duel'; }
    // Look up a catalog entry by game id — needed when a 'random' quick-match
    // (or cross-game live pair) resolves to a different game than queued.
    function findCatalogGame(id) {
        try {
            var list = (typeof games !== 'undefined' && games) ? games : [];
            for (var i = 0; i < list.length; i++) {
                if (String(list[i].id) === String(id) || String(list[i].slug) === String(id)) return list[i];
            }
        } catch (e) { /* catalog binding unavailable */ }
        return null;
    }

    /* ── Small helpers ── */
    function $(id) { return document.getElementById(id); }

// 🎆 New Year "2x RP" duel event — Dec 30 – Jan 1 (UTC month/day, recurring
// every year). Mirrors SmarTokBackend/services/seasonalBadges.js.
function isNewYearEventWindow(now) {
    var d = now || new Date();
    var m = d.getUTCMonth(), day = d.getUTCDate();
    return (m === 11 && day >= 30) || (m === 0 && day <= 1);
}
// Seasonal year variables (UTC) — Dec 2026 / Jan 2027 → newYear 2027.
function getSeasonalYears(now) {
    var d = now || new Date();
    var y = d.getUTCFullYear();
    var endingYear = d.getUTCMonth() === 0 ? y - 1 : y;
    return { endingYear: endingYear, newYear: endingYear + 1 };
}
    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    // Legacy writes sometimes persist the token wrapped in quotes — strip
    // them so the Bearer header is never malformed.
    function cleanToken(raw) {
        if (raw == null) return null;
        var t = String(raw).replace(/^["']+|["']+$/g, '').trim();
        return t || null;
    }
    function getToken() { try { return cleanToken(localStorage.getItem(TOKEN_KEY)); } catch (e) { return null; } }
    function getUser() {
        try { return JSON.parse(localStorage.getItem(USER_KEY) || 'null'); } catch (e) { return null; }
    }
    function authHeaders() {
        var t = getToken();
        return t ? { 'Authorization': 'Bearer ' + t } : null;
    }
    function toast(msg) {
        if (typeof window.toast === 'function') { window.toast(msg); return; }
        var t = $('toast');
        if (t) { t.textContent = msg; t.style.display = 'block'; setTimeout(function () { t.style.display = 'none'; }, 2600); }
    }
    function tr(key) { return (typeof window.tr === 'function') ? window.tr(key) : key; }
    // {var} interpolation — same contract as notifications.js trVars().
    function trVars(key, vars) {
        var s = tr(key);
        if (vars) {
            Object.keys(vars).forEach(function (k) {
                s = String(s).split('{' + k + '}').join(String(vars[k]));
            });
        }
        return s;
    }
    function tagFor(type) {
        if (type === 'bot') return tr('duel_tag_rival');
        if (type === 'ghost') return tr('duel_tag_ghost');
        if (type === 'challenge') return tr('duel_tag_challenge');
        return tr('duel_tag_live');
    }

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
                '<div class="duel-radar-title" id="duel-radar-title">' + tr('duel_searching') + '</div>' +
                '<div class="duel-radar-sub" id="duel-radar-sub">' + tr('duel_sub_ranked') + '</div>' +
                '<div class="duel-radar-time" id="duel-radar-time">0s</div>' +
                '<button class="duel-btn duel-btn-ghost" id="duel-radar-cancel">' + tr('duel_cancel') + '</button>' +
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
                '<span class="duel-hud-avatar-slot" id="duel-hud-my-avatar"></span>' +
                '<div class="duel-hud-meta"><div class="duel-hud-name" id="duel-hud-my-name"></div>' +
                '<div class="duel-hud-score" id="duel-hud-my-score">0</div></div>' +
              '</div>' +
              '<div class="duel-hud-center">' +
                '<div class="duel-tug"><div class="duel-tug-fill" id="duel-tug-fill"></div>' +
                '<div class="duel-tug-line"></div></div>' +
                '<div class="duel-hud-timer" id="duel-hud-timer">0:00</div>' +
                '<div class="duel-hud-sd" id="duel-hud-sd" style="display:none"></div>' +
              '</div>' +
              '<div class="duel-hud-side duel-hud-opp">' +
                '<div class="duel-hud-meta"><div class="duel-hud-name" id="duel-hud-opp-name"></div>' +
                '<div class="duel-hud-score" id="duel-hud-opp-score">0</div></div>' +
                '<span class="duel-hud-avatar-slot" id="duel-hud-opp-avatar"></span></div>' +
              '</div>' +
            '</div>' +
            // Match result overlay
            '<div id="duel-result" class="duel-overlay" style="display:none">' +
              '<div class="duel-card duel-result-card">' +
                '<div class="duel-result-outcome" id="duel-result-outcome">' + tr('duel_victory') + '</div>' +
                '<div class="duel-result-players">' +
                  '<div class="duel-result-side" id="duel-result-me"></div>' +
                  '<div class="duel-result-mid">VS</div>' +
                  '<div class="duel-result-side" id="duel-result-opp"></div>' +
                '</div>' +
                '<div class="duel-result-elo" id="duel-result-elo"></div>' +
                '<div class="duel-result-streak" id="duel-result-streak"></div>' +
                '<div class="duel-result-btns">' +
                  '<button class="duel-btn duel-btn-primary" id="duel-result-again">' + tr('duel_play_again') + '</button>' +
                  '<button class="duel-btn duel-btn-ghost" id="duel-result-share">' + tr('duel_share') + '</button>' +
                  '<button class="duel-btn duel-btn-ghost" id="duel-result-close">' + tr('duel_close') + '</button>' +
                '</div>' +
              '</div>' +
            '</div>' +
            // ⚔️ 1v1 Ranked Arena — stats header + leaderboard/history tabs
            '<div id="duel-arena" class="duel-overlay" style="display:none">' +
              '<div class="duel-card duel-arena-card">' +
                '<div class="duel-arena-head">' +
                  '<div class="duel-arena-tier" id="duel-arena-tier">—</div>' +
                  '<div class="duel-arena-elo" id="duel-arena-elo">— RP</div>' +
                  '<div class="duel-arena-record" id="duel-arena-record"></div>' +
                  '<div class="duel-arena-streak" id="duel-arena-streak"></div>' +
                  '<button class="duel-btn duel-btn-ghost duel-arena-share" id="duel-arena-share">' + tr('duel_share') + '</button>' +
                '</div>' +
                '<div id="duel-event-banner" class="duel-event-banner" style="display:none">' + trVars('duel_event_banner', { year: getSeasonalYears().newYear }) + '</div>' +
                '<div class="duel-arena-tabs">' +
                  '<button class="duel-tab active" data-tab="lb">' + tr('duel_tab_leaderboard') + '</button>' +
                  '<button class="duel-tab" data-tab="history">' + tr('duel_tab_history') + '</button>' +
                  '<button class="duel-tab" data-tab="challenges">' + tr('duel_tab_challenges') +
                    '<span class="duel-tab-badge" id="duel-tab-ch-badge" style="display:none"></span></button>' +
                '</div>' +
                '<div id="duel-arena-list" class="duel-arena-list"></div>' +
                '<button class="duel-btn duel-btn-ghost" id="duel-arena-close">' + tr('duel_close') + '</button>' +
              '</div>' +
            '</div>' +
            // ⚔️ Challenge a Friend — username search → POST /api/duels/challenge
            // → copyable ?challenge=<id> link. Also hosts the incoming-challenge
            // accept/decline prompt opened by the deep-link handler.
            '<div id="duel-challenge-modal" class="duel-overlay" style="display:none">' +
              '<div class="duel-card duel-challenge-card">' +
                '<div class="duel-arena-head">' +
                  '<div class="duel-challenge-title" id="duel-ch-title">' + tr('duel_ch_title') + '</div>' +
                  '<button class="duel-btn duel-btn-ghost" id="duel-ch-close">✕</button>' +
                '</div>' +
                '<div id="duel-ch-searchwrap">' +
                  '<div class="duel-ch-searchrow">' +
                    '<input id="duel-ch-input" class="duel-ch-input" type="text" placeholder="' + tr('duel_ch_placeholder') + '" autocomplete="off" maxlength="40">' +
                    '<button class="duel-btn duel-btn-primary" id="duel-ch-search">' + tr('duel_ch_search_btn') + '</button>' +
                  '</div>' +
                  '<div id="duel-ch-results" class="duel-ch-results"></div>' +
                '</div>' +
                '<div id="duel-ch-incoming" style="display:none">' +
                  '<div class="duel-ch-incoming-text" id="duel-ch-incoming-text"></div>' +
                  '<div class="duel-ch-incoming-btns">' +
                    '<button class="duel-btn duel-btn-primary" id="duel-ch-accept">' + tr('duel_accept') + '</button>' +
                    '<button class="duel-btn duel-btn-ghost" id="duel-ch-decline">' + tr('duel_decline') + '</button>' +
                  '</div>' +
                '</div>' +
                '<div id="duel-ch-sent" class="duel-ch-sent" style="display:none"></div>' +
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
            tugFill: $('duel-tug-fill'), hudTimer: $('duel-hud-timer'), sd: $('duel-hud-sd'),
            result: $('duel-result'), outcome: $('duel-result-outcome'),
            rMe: $('duel-result-me'), rOpp: $('duel-result-opp'),
            rElo: $('duel-result-elo'), rStreak: $('duel-result-streak'),
            arena: $('duel-arena'), arenaTier: $('duel-arena-tier'), arenaElo: $('duel-arena-elo'),
            arenaRecord: $('duel-arena-record'), arenaStreak: $('duel-arena-streak'),
            arenaList: $('duel-arena-list'),
            chModal: $('duel-challenge-modal'), chTitle: $('duel-ch-title'),
            chSearchWrap: $('duel-ch-searchwrap'), chInput: $('duel-ch-input'),
            chSearch: $('duel-ch-search'), chResults: $('duel-ch-results'),
            chIncoming: $('duel-ch-incoming'), chIncomingText: $('duel-ch-incoming-text'),
            chAccept: $('duel-ch-accept'), chDecline: $('duel-ch-decline'),
            chSent: $('duel-ch-sent'), chClose: $('duel-ch-close'),
            tabChBadge: $('duel-tab-ch-badge'),
        };
        $('duel-radar-cancel').addEventListener('click', cancelQueue);
        $('duel-result-again').addEventListener('click', rematch);
        $('duel-result-share').addEventListener('click', doShare);
        $('duel-result-close').addEventListener('click', closeResultAndExit);
        $('duel-arena-close').addEventListener('click', closeArena);
        $('duel-arena-share').addEventListener('click', doShare);
        // ⚔️ Challenge a Friend modal wiring.
        els.chClose.addEventListener('click', closeChallengeModal);
        els.chModal.addEventListener('click', function (ev) { if (ev.target === els.chModal) closeChallengeModal(); });
        els.chSearch.addEventListener('click', searchChallengeUsers);
        els.chInput.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') searchChallengeUsers(); });
        els.chAccept.addEventListener('click', function () { respondToIncoming(true); });
        els.chDecline.addEventListener('click', function () { respondToIncoming(false); });
        // Delegated clicks inside the arena list (Accept/Decline/Start buttons).
        els.arenaList.addEventListener('click', function (ev) {
            var btn = ev.target && ev.target.closest ? ev.target.closest('[data-ch-action]') : null;
            if (!btn) return;
            var id = parseInt(btn.getAttribute('data-ch-id'), 10);
            var action = btn.getAttribute('data-ch-action');
            if (!Number.isInteger(id)) return;
            if (action === 'accept' || action === 'decline') respondChallenge(id, action);
            else if (action === 'start') startAcceptedChallenge(id);
        });
        // Delegated ⚔️ send buttons inside challenge-user search results.
        els.chResults.addEventListener('click', function (ev) {
            var btn = ev.target && ev.target.closest ? ev.target.closest('.duel-ch-send') : null;
            if (btn) sendChallengeTo(btn.getAttribute('data-uid'));
        });
        els.arena.querySelectorAll('.duel-tab').forEach(function (tab) {
            tab.addEventListener('click', function () { switchArenaTab(tab.getAttribute('data-tab')); });
        });
        applyDuelI18n();
        return els;
    }

    // Re-localize the static duel chrome after a language switch — the DOM
    // is built once, so labels baked at build time are refreshed here.
    // Dynamic areas (arena list, challenge results, toasts) always render
    // in the current language at event time.
    function applyDuelI18n() {
        if (!els.root) return;
        var set = function (id, key) { var n = $(id); if (n) n.textContent = tr(key); };
        set('duel-radar-title', 'duel_searching');
        set('duel-radar-cancel', 'duel_cancel');
        set('duel-result-again', 'duel_play_again');
        set('duel-result-share', 'duel_share');
        set('duel-result-close', 'duel_close');
        set('duel-arena-share', 'duel_share');
        set('duel-arena-close', 'duel_close');
        var bannerTxt = $('duel-event-banner');
        if (bannerTxt) bannerTxt.textContent = trVars('duel_event_banner', { year: getSeasonalYears().newYear });
        set('duel-ch-search', 'duel_ch_search_btn');
        set('duel-ch-accept', 'duel_accept');
        set('duel-ch-decline', 'duel_decline');
        var banner = $('duel-event-banner');
        if (banner) banner.style.display = isNewYearEventWindow() ? '' : 'none';
        var input = $('duel-ch-input');
        if (input) input.setAttribute('placeholder', tr('duel_ch_placeholder'));
        els.arena && els.arena.querySelectorAll('.duel-tab').forEach(function (tab) {
            var key = tab.getAttribute('data-tab') === 'lb' ? 'duel_tab_leaderboard'
                : tab.getAttribute('data-tab') === 'history' ? 'duel_tab_history'
                : 'duel_tab_challenges';
            if (tab.firstChild && tab.firstChild.nodeType === 3) tab.firstChild.nodeValue = tr(key);
        });
    }
    window.duelApplyI18n = applyDuelI18n;

    function avatarHtml(user, cls) {
        var url = user && (user.avatar_url || user.avatar);
        if (url) return '<img class="' + cls + '" src="' + esc(url) + '" alt="">';
        var name = (user && (user.username || user.name)) || '?';
        return '<div class="' + cls + ' duel-avatar-fallback">' + esc(String(name).slice(0, 1).toUpperCase()) + '</div>';
    }

    // HUD avatars live inside stable slot elements — innerHTML is swapped
    // instead of replacing the node, so a second duel / Play Again can never
    // hit a detached element (the old outerHTML swap left els.*Avatar null
    // whenever the fallback markup lacked the id, crashing showHud()).
    function setHudAvatar(id, user) {
        var slot = $(id);
        if (slot) slot.innerHTML = avatarHtml(user, 'duel-hud-avatar');
        return slot;
    }

    /* ── Profile pill ── */
    function refreshProfilePill() {
        // Game cards show ONLY the "Duel"/"Duelo" label — rankPoints lives
        // exclusively in the navbar pill (#duel-hub-elo) and the Arena modal.
        document.querySelectorAll('.card-duel').forEach(function (btn) {
            btn.innerHTML = duelBtnLabel();
            if (profile) {
                btn.title = trVars('duel_profile_title', {
                    tier: profile.tier || tr('duel_unranked'),
                    rp: profile.rankPoints != null ? profile.rankPoints : 0,
                    streak: profile.winStreak || 0
                });
            } else {
                btn.title = tr('duel_sub_ranked');
            }
        });
    }

    async function fetchProfile() {
        var headers = authHeaders();
        if (!headers) return; // guest — nothing to fetch, no 401/403 noise
        try {
            var res = await fetch(API_BASE + '/api/duels/profile', { headers: headers });
            if (res.status === 401 || res.status === 403) {
                // Stored JWT is expired/invalid — never leave the user
                // spinning on the radar; force a clean re-auth instead.
                if (queuedGameId || (els && els.radar && els.radar.style.display !== 'none')) {
                    handleSessionExpired();
                }
                return;
            }
            var data = await res.json();
            if (data && data.success && data.profile) {
                profile = data.profile;
                refreshProfilePill();
                refreshHubPill();
                // A ?challenge=<id> deep link may have been parked while the
                // user was logged out — retry now that a session exists.
                maybeHandlePendingChallenge();
                refreshChallengeBadge();
            }
        } catch (e) { /* offline — duel still works with defaults */ }
    }

    // Session expired mid-flow: close the radar, leave the queue, surface a
    // clear message and route the user back through the auth modal.
    function handleSessionExpired() {
        if (socket && socket.connected) socket.emit('duel_queue_leave');
        queuedGameId = null;
        activePendingGame = null;
        hideRadar();
        profile = null;
        refreshProfilePill();
        refreshHubPill();
        toast(tr('duel_session_expired'));
        if (typeof window.openAuthModal === 'function') window.openAuthModal();
    }

    /* ── Socket lifecycle ── */
    function ensureSocket() {
        if (socket && socket.connected) {
            // Re-bind after cleanup() unbound the handlers — otherwise a
            // second duel on the same socket never receives duel_matched.
            bindSocketHandlers();
            return Promise.resolve(socket);
        }
        return new Promise(function (resolve, reject) {
            if (typeof io !== 'function') {
                reject(new Error('socket.io client not loaded'));
                return;
            }
            var settled = false;
            var fail = function (err) {
                if (settled) return; settled = true;
                clearTimeout(connectFailsafe);
                var msg = err && (err.message || String(err)) || 'unknown';
                console.warn('[DUEL] socket connect_error:', msg);
                reject(new Error(msg));
            };
            try {
                socket = io(SOCKET_URL, {
                    transports: ['websocket'],
                    auth: { token: getToken() },
                    reconnection: true,
                    reconnectionAttempts: 5,
                    reconnectionDelay: 1000,
                    timeout: 20000
                });
                // Fresh Socket instance — handlers must bind onto it even if
                // a previous socket was torn down without unbindSocketHandlers.
                socketHandlersBound = false;
            } catch (e) { fail(e); return; }
            // Render free-tier cold starts can exceed the handshake window —
            // give the first connect a hard cap so the radar never hangs.
            var connectFailsafe = setTimeout(function () {
                fail(new Error('connection timeout'));
            }, 25000);
            socket.once('connect', function () {
                if (settled) return; settled = true;
                clearTimeout(connectFailsafe);
                var u = getUser();
                socket.emit('user_connect', { userId: u && u.id ? String(u.id) : '', token: getToken() });
                bindSocketHandlers();
                resolve(socket);
            });
            socket.once('connect_error', fail);
        });
    }

    function bindSocketHandlers() {
        if (socketHandlersBound || !socket) return;
        socketHandlersBound = true;
        socket.on('duel_queue_status', onQueueStatus);
        socket.on('duel_matched', onMatched);
        socket.on('duel_start', onDuelStart);
        socket.on('duel_state', onOpponentState);
        socket.on('duel_waiting_opponent', function () { setWaiting(true); });
        socket.on('duel_sudden_death', onSuddenDeath);
        socket.on('duel_completed', onCompleted);
        // ⚔️ Direct-challenge lifecycle nudges — refresh the inbox badge and
        // invalidate the cached Challenges tab so it never shows stale rows.
        ['duel_challenge_received', 'duel_challenge_accepted', 'duel_challenge_declined'].forEach(function (ev) {
            socket.on(ev, function () {
                arenaData.challenges = null;
                refreshChallengeBadge();
            });
        });
        socket.on('duel_forfeit', onForfeit);
        socket.on('duel_abandoned', onAbandoned);
        socket.on('duel_rematch_request', onRematchRequest);
        socket.on('duel_error', function (d) {
            if (d && (d.code === 'AUTH_REQUIRED' || /auth|sign in|session/i.test(String(d.message || '')))) {
                handleSessionExpired();
                return;
            }
            toast(tr('duel_error_prefix') + ': ' + (d && (d.message || d.reason) || tr('duel_unknown')));
        });
        // Presence-layer auth rejection (bad/expired JWT on user_connect).
        socket.on('auth_error', function () { handleSessionExpired(); });
        // 🔔 In-app bell badge — the backend fans every notifications-table
        // insert out as 'new_notification'; notifications.js listens for the
        // custom window event to refresh its unread count live.
        socket.on('new_notification', function (d) {
            try {
                window.dispatchEvent(new CustomEvent('smartok:new_notification', { detail: d }));
            } catch (e) { /* ignore */ }
        });
        // A dead socket mid-search must never leave the radar spinning.
        socket.on('disconnect', function () {
            if (queuedGameId && els && els.radar && els.radar.style.display !== 'none') {
                queuedGameId = null;
                isSearching = false;
                pendingSeq = 0;
                hideRadar();
                toast(tr('duel_conn_lost'));
            }
        });
    }

    function unbindSocketHandlers() {
        if (!socket) return;
        ['duel_queue_status', 'duel_matched', 'duel_start', 'duel_state', 'duel_waiting_opponent',
         'duel_sudden_death', 'duel_completed', 'duel_forfeit', 'duel_abandoned', 'duel_rematch_request',
         'duel_challenge_received', 'duel_challenge_accepted', 'duel_challenge_declined',
         'duel_error', 'new_notification', 'auth_error'].forEach(function (ev) { socket.off(ev); });
        socketHandlersBound = false;
    }

    /* ── Queue / radar ── */
    function showRadar(game) {
        ensureDom();
        els.radar.style.display = 'flex';
        els.radarSub.textContent = (game && game.title ? game.title + ' · ' : '') + tr('duel_ranked_short');
        var t0 = Date.now();
        els.radarTime.textContent = '0s';
        clearInterval(radarTimer);
        radarTimer = setInterval(function () {
            els.radarTime.textContent = Math.floor((Date.now() - t0) / 1000) + 's';
        }, 500);
        // Failsafe: never leave the user stuck if the socket drops silently
        // or the server is slow to wake — 12s hard cap, then bail out cleanly.
        setTimeout(function () {
            if (queuedGameId && els.radar.style.display !== 'none') {
                cancelQueue();
                toast(tr('duel_no_opponent'));
                if (typeof window.closePlayer === 'function') window.closePlayer();
            }
        }, 12000);
    }

    function hideRadar() {
        clearInterval(radarTimer);
        if (els && els.radar) els.radar.style.display = 'none';
    }

    function cancelQueue() {
        // Invalidate the in-flight search BEFORE leaving — any late
        // duel_matched is then ignored client-side too.
        searchSeq++;
        pendingSeq = 0;
        isSearching = false;
        if (socket && socket.connected) socket.emit('duel_queue_leave');
        queuedGameId = null;
        activePendingGame = null;
        hideRadar();
        if (typeof window.closePlayer === 'function') window.closePlayer();
    }

    function onQueueStatus(d) {
        if (!d) return;
        if (d.state === 'ghost_opponent') els.radarSub.textContent = tr('duel_sub_ghost');
        else if (d.state === 'bot_opponent') els.radarSub.textContent = tr('duel_sub_bot');
    }

    /* ── VS intro ── */
    function showVsCard(match, done) {
        ensureDom();
        var me = getUser() || {};
        var myName = (match.you && match.you.username) || me.username || me.name || tr('duel_you');
        var myElo = (profile && profile.rankPoints != null ? profile.rankPoints : 0);
        var myTier = profile ? profile.tier : '';
        els.vsMe.innerHTML =
            avatarHtml({ avatar_url: me.avatar_url || me.avatar, username: myName }, 'duel-vs-avatar') +
            '<div class="duel-vs-name">' + esc(myName) + '</div>' +
            '<div class="duel-vs-elo">' + myElo + ' RP' + (myTier ? ' · ' + esc(myTier) : '') + '</div>';

        var opp = match.opponent || {};
        var oppName = opp.username || opp.botName || tr('duel_tag_rival');
        var oppRp = opp.rankPoints != null ? opp.rankPoints : 0;
        var oppTag = tagFor(match.opponentType);
        els.vsOpp.innerHTML =
            avatarHtml({ avatar_url: opp.avatar, username: oppName }, 'duel-vs-avatar') +
            '<div class="duel-vs-name">' + esc(oppName) + '</div>' +
            '<div class="duel-vs-elo">' + oppRp + ' RP · ' + esc(oppTag) + '</div>';

        els.vs.style.display = 'flex';
        clearTimeout(vsTimer);
        vsTimer = setTimeout(function () {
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
        // Guarantee the overlay stays a flex column while the HUD is live so
        // the bar gets its own row and can never overlay the game canvas.
        if (overlay) overlay.classList.add('duel-active');
        els.hud.style.display = 'flex';

        var myName = (match.you && match.you.username) || me.username || me.name || tr('duel_you');
        if (els.myName) els.myName.textContent = myName;
        els.myAvatar = setHudAvatar('duel-hud-my-avatar',
            { avatar_url: me.avatar_url || me.avatar, username: myName });

        var opp = match.opponent || {};
        var oppName = opp.username || opp.botName || tr('duel_tag_rival');
        if (els.oppName) els.oppName.textContent = oppName;
        els.oppAvatar = setHudAvatar('duel-hud-opp-avatar',
            { avatar_url: opp.avatar, username: oppName });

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
        clearSuddenDeath();
        if (!els) return;
        if (els.hud) els.hud.style.display = 'none';
        var overlay = $(PLAYER_OVERLAY_ID);
        if (overlay) overlay.classList.remove('duel-active');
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
        els.hudTimer.textContent = waiting ? tr('duel_waiting') : fmtTime(activeDuel ? Date.now() - activeDuel.startedAt : 0);
    }

    /* ── Sudden Death / chase window ──
       Server arms a strict 15s window when the first finisher's score leads
       the opponent's replayed pace (duelEngine.armSuddenDeath). duel_completed
       is guaranteed at endsAt, but this client must (a) show the countdown so
       the "Finalizing…" card doesn't look frozen, and (b) recover if the
       completion emit is ever swallowed — there is no status REST endpoint,
       so the fallback is re-emitting our stored duel_result, which resolves
       the chase instantly server-side. */
    function suddenDeathLabel(isChaser, target, seconds) {
        return isChaser
            ? trVars('duel_sd_chase', { score: target, s: seconds })
            : trVars('duel_sd_death', { s: seconds });
    }

    function onSuddenDeath(d) {
        if (!activeDuel || !d || d.matchUuid !== activeDuel.matchUuid || !els.sd) return;
        var endsAt = Math.max(0, Math.round(Number(d.endsAt) || 0));
        if (!endsAt || endsAt <= Date.now() - 500) return; // already expired — server resolves on its own
        activeDuel.suddenDeath = {
            targetScore: Math.max(0, Math.round(Number(d.targetScore) || 0)),
            endsAt: endsAt,
            chaserSide: d.chaserSide === 'b' ? 'b' : 'a',
        };
        els.sd.style.display = 'block';
        var render = function () {
            var sd = activeDuel && activeDuel.suddenDeath;
            if (!sd || !els.sd) { clearSuddenDeath(); return; }
            var secs = Math.max(0, Math.ceil((sd.endsAt - Date.now()) / 1000));
            var isChaser = activeDuel.role === sd.chaserSide;
            els.sd.textContent = suddenDeathLabel(isChaser, sd.targetScore, secs);
            els.sd.className = 'duel-hud-sd ' + (isChaser ? 'duel-hud-sd-chaser' : 'duel-hud-sd-finisher');
        };
        clearInterval(sdTimer);
        render();
        sdTimer = setInterval(render, 250);
        // Watchdog: duel_completed should land at ~endsAt. If it hasn't by
        // endsAt+2.5s the socket event was likely missed — nudge the server
        // once with our stored result so finalizeDuel resolves immediately.
        clearTimeout(sdWatchdog);
        sdWatchdog = setTimeout(function () {
            if (activeDuel && activeDuel.suddenDeath && !activeDuel.completed &&
                activeDuel.resultPayload && socket && socket.connected) {
                socket.emit('duel_result', activeDuel.resultPayload);
            }
        }, Math.max(0, endsAt - Date.now()) + 2500);
    }

    function clearSuddenDeath() {
        clearInterval(sdTimer); sdTimer = null;
        clearTimeout(sdWatchdog); sdWatchdog = null;
        if (activeDuel) activeDuel.suddenDeath = null;
        if (els && els.sd) { els.sd.style.display = 'none'; els.sd.textContent = ''; }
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
        // Sandbox / multi-minigame hub titles can never be duel opponents.
        if (game.id !== 'random' && !isDuelable(game.id)) {
            toast(tr('duel_not_duelable'));
            return;
        }
        ensureDom();

        // Ranked duels require a real account — guests get the login modal.
        if (!getToken() || !getUser()) {
            toast(tr('duel_signin_play'));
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
            console.warn('[DUEL] ensureSocket failed:', e && e.message);
            toast(tr('duel_conn_failed') + ' — ' + ((e && e.message) || tr('duel_try_again')));
            return;
        }

        // New search generation — supersedes any previous in-flight join.
        searchSeq++;
        pendingSeq = searchSeq;
        isSearching = true;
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
        // Duplicate-delivery guard — the backend emits duel_matched over the
        // socket AND returns the same payload in the REST accept/start
        // response; whichever copy arrives second must not relaunch.
        if (match && match.matchUuid && activeDuel &&
            activeDuel.matchUuid === match.matchUuid && !activeDuel.completed) {
            return;
        }
        // ⚔️ Direct challenges (opponentType 'challenge') arrive WITHOUT an
        // active queue search — accepting a challenge emits duel_matched to
        // both sockets. They win over any in-progress random search.
        var isChallengeMatch = match && match.opponentType === 'challenge';
        // Stale-match guard: the user cancelled (or started a newer search)
        // while the server was still matching — never launch that game.
        if (!isChallengeMatch && (!isSearching || pendingSeq !== searchSeq)) {
            if (socket && socket.connected) socket.emit('duel_queue_leave');
            return;
        }
        isSearching = false;
        hideRadar();
        queuedGameId = null;
        var game = activePendingGame;
        activePendingGame = null;
        if (isChallengeMatch) {
            // Resolve the real catalog entry from the server-locked gameId —
            // the challenger may have picked a different game than whatever
            // card/page the recipient happens to be on. The `games` catalog
            // loads async and can still be empty on a fresh page (deep-link
            // accept, arena accept before ever browsing) — never drop the
            // match: fall back to a games.smartok.app URL built from the id.
            game = findCatalogGame(match.gameId) || game;
            if (!game && match.gameId) {
                game = {
                    id: match.gameId,
                    title: humanizeGameId(match.gameId),
                    url: 'https://games.smartok.app/' + encodeURIComponent(match.gameId) + '/',
                    icon: '',
                };
            }
            if (!game) return; // no gameId at all — nothing to launch
            // Open the player chrome if the user is still on the catalog —
            // a challenge match always hijacks the screen like a queue match.
            var po = $(PLAYER_OVERLAY_ID);
            var poHidden = !po || po.style.display === 'none' ||
                (po.style.display === '' && window.getComputedStyle && getComputedStyle(po).display === 'none');
            if (poHidden) {
                openPlayerChromeOnly(game);
            } else {
                try { activeGame = game; } catch (e) { /* binding unavailable */ }
                var pt = document.getElementById('player-title');
                if (pt) pt.textContent = game.title;
            }
        }
        if (!game) return;

        // Tear down timers left over from a previous match so a stale VS
        // card, HUD ticker, GO burst or 4s result fallback can never fire
        // into the new match (the old 0-0 auto-finish loop).
        clearTimeout(resultFallbackTimer); resultFallbackTimer = null;
        clearTimeout(vsTimer); vsTimer = null;
        clearInterval(hudTimer); hudTimer = null;
        clearSuddenDeath();
        goBurstTimers.forEach(clearTimeout); goBurstTimers = [];

        // 'random' quick-match (or any cross-game live pair) resolves server-
        // side to the real gameId — swap in the catalog entry so the duel
        // URL, title and scoring all target the resolved game.
        var resolvedId = match.gameId || game.id;
        if (String(game.id) !== String(resolvedId)) {
            var rg = findCatalogGame(resolvedId);
            if (rg) game = rg;
        }

        var mySide = match.role === 'b' ? 'b' : 'a';
        // ⚔️ A duel match is now active — hide the portal "Back to Hub"
        // button for the whole match; the player exits via the result
        // modal's Close button. app.js GAME_STATE_CHANGE handlers check
        // this flag so game-over telemetry can't resurrect it mid-duel.
        window.__smartokDuelActive = true;
        try { if (typeof window.hideBackToGames === 'function') window.hideBackToGames(); } catch (e) { /* ignore */ }
        activeDuel = {
            matchUuid: match.matchUuid,
            gameId: match.gameId || game.id,
            game: game,
            role: mySide,
            oppSide: mySide === 'a' ? 'b' : 'a',
            me: match.you || null,
            opp: match.opponent || null,
            myScore: 0, oppScore: 0,
            startedAt: 0, resultSent: false, completed: false,
            opponentType: match.opponentType || 'live',
            // Match-start gate: VS card done + iframe/bridge ready → emit
            // duel_client_ready; server duel_start → DUEL_GO into the iframe.
            vsDone: false, iframeLoaded: false, bridgeReady: false, readySent: false,
            goStarted: false,
        };

        // BroadcastChannel fallback: the duel-bridge inside the iframe posts
        // DUEL_* payloads here too, so the result reaches us even if the
        // postMessage frame hop is swallowed.
        if (duelChannel) { try { duelChannel.close(); } catch (e) { /* ignore */ } duelChannel = null; }
        try {
            duelChannel = new BroadcastChannel('smartok_duel_' + match.matchUuid);
            duelChannel.onmessage = function (ev) {
                var d = ev && ev.data;
                if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) { return; } }
                if (d && typeof d === 'object' && typeof d.type === 'string') onGameMessage(d);
            };
        } catch (e) { duelChannel = null; /* BroadcastChannel unavailable */ }

        showVsCard(match, function () {
            if (!activeDuel) return; // match was torn down during the VS card
            var frame = $(IFRAME_ID);
            activeDuel.vsDone = true;
            if (frame) {
                frame.addEventListener('load', function onFrameLoad() {
                    frame.removeEventListener('load', onFrameLoad);
                    if (activeDuel) {
                        activeDuel.iframeLoaded = true;
                        // Small grace so DUEL_READY (bridge init) wins the race.
                        setTimeout(maybeEmitClientReady, 400);
                        // Late load after duel_start → re-release the gate.
                        if (activeDuel.goStarted) sendGoToGame();
                    }
                });
                frame.src = buildDuelUrl(game, match);
            }
            showHud(match);
        });
    }

    // Emits duel_client_ready exactly once per match, after the VS card AND
    // the iframe (or its duel-bridge DUEL_READY) are confirmed up.
    function maybeEmitClientReady() {
        if (!activeDuel || activeDuel.readySent || !activeDuel.vsDone) return;
        if (!activeDuel.bridgeReady && !activeDuel.iframeLoaded) return;
        activeDuel.readySent = true;
        if (socket && socket.connected) {
            socket.emit('duel_client_ready', { matchUuid: activeDuel.matchUuid });
        }
    }

    // Server duel_start → both players begin at the same instant: reset the
    // HUD clock and release the iframe's "Get Ready" input lock via DUEL_GO.
    function onDuelStart(d) {
        if (!activeDuel || !d || d.matchUuid !== activeDuel.matchUuid) return;
        activeDuel.startedAt = Date.now();
        activeDuel.goStarted = true;
        if (els.hudTimer) els.hudTimer.textContent = '0:00';
        sendGoToGame();
        // Retry burst — the bridge may still be inside its Get Ready gate or
        // a frame hop may have swallowed the first DUEL_GO.
        goBurstTimers.forEach(clearTimeout);
        goBurstTimers = [0, 250, 500, 750, 1000, 1500, 2000].map(function (ms) {
            return setTimeout(function () {
                if (activeDuel && activeDuel.goStarted &&
                    activeDuel.matchUuid === d.matchUuid) sendGoToGame();
            }, ms);
        });
    }
    function sendGoToGame() {
        if (!activeDuel) return;
        var payload = JSON.stringify({ type: 'DUEL_GO', matchUuid: activeDuel.matchUuid });
        var frame = $(IFRAME_ID);
        try { if (frame && frame.contentWindow) frame.contentWindow.postMessage(payload, '*'); } catch (e) { /* ignore */ }
        try { if (duelChannel) duelChannel.postMessage(payload); } catch (e) { /* ignore */ }
    }

    var lastStateEmit = 0;
    function onGameMessage(payload) {
        if (!payload || typeof payload !== 'object' || !activeDuel) return;
        if (payload.matchUuid && payload.matchUuid !== activeDuel.matchUuid) return;
        var type = payload.type;
        if (type === 'DUEL_READY') {
            // Bridge is alive inside the loaded game — counts as iframe-ready.
            if (activeDuel) {
                activeDuel.bridgeReady = true;
                activeDuel.iframeLoaded = true;
                maybeEmitClientReady();
                // Late DUEL_READY after duel_start → re-release the gate.
                if (activeDuel.goStarted) sendGoToGame();
            }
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
                    delta: Math.round(Number(payload.delta) || 0),
                    level: payload.level || 0,
                    progress: payload.elapsedMs || 0
                });
            }
        } else if (type === 'DUEL_RESULT') {
            // Stale-result guard: only the live matchUuid may finish the
            // match — a leftover DUEL_RESULT from a previous game is ignored.
            if (!payload.matchUuid || payload.matchUuid !== activeDuel.matchUuid) return;
            if (activeDuel.resultSent) return;
            activeDuel.resultSent = true;
            setWaiting(true);
            var resultPayload = {
                matchUuid: activeDuel.matchUuid,
                score: Math.max(0, Math.round(Number(payload.score) || activeDuel.myScore || 0)),
                durationMs: payload.durationMs || (activeDuel.startedAt ? Date.now() - activeDuel.startedAt : 0),
                timeline: Array.isArray(payload.timeline) ? payload.timeline : [],
                died: payload.died === true
            };
            activeDuel.resultPayload = resultPayload; // re-emitted by the SD watchdog if duel_completed is missed
            if (socket && socket.connected) {
                socket.emit('duel_result', resultPayload);
            }
            // Show the result card IMMEDIATELY — the player is never frozen
            // on a dead game-over screen waiting for the opponent's timer.
            // duel_completed still upgrades this card in place with the
            // authoritative ±RP + real avatars when it arrives.
            showFallbackResult();
            clearTimeout(resultFallbackTimer);
            resultFallbackTimer = setTimeout(function () {
                if (activeDuel && !activeDuel.completed) showFallbackResult();
            }, 4000);
        } else if (type === 'DUEL_PLAY_AGAIN') {
            // Bridge saw a post-game-over restart click or a score reset —
            // tear down the dead match and re-queue for a FRESH opponent/seed.
            if (activeDuel && payload.matchUuid === activeDuel.matchUuid) requeueFresh();
        }
    }

    /* ── Result card — side-by-side players (You LEFT, Rival RIGHT) ── */
    function resultSideHtml(user, fallbackName, score) {
        var name = (user && (user.username || user.name)) || fallbackName || '—';
        var avatar = user && (user.avatar_url || user.avatar || user.avatarUrl);
        return avatarHtml({ avatar_url: avatar, username: name }, 'duel-result-avatar') +
            '<div class="duel-result-side-name">' + esc(name) + '</div>' +
            '<div class="duel-result-side-score">' + (score == null ? '—' : score) + '</div>';
    }

    // Fills the VS-style result row: real avatars + usernames for BOTH
    // players. duel_completed may carry fresher live briefs (d.players).
    function fillResultPlayers(myScore, oppScore, d) {
        if (!els.rMe || !els.rOpp) return;
        var me = getUser() || {};
        var players = d && d.players;
        var myBrief = players && players[activeDuel.role];
        var oppBrief = players && players[activeDuel.oppSide];
        var myName = (myBrief && myBrief.username) ||
            (activeDuel.me && (activeDuel.me.username || activeDuel.me.name)) ||
            me.username || me.name || tr('duel_you');
        var myAvatar = (myBrief && myBrief.avatar) ||
            (activeDuel.me && (activeDuel.me.avatar || activeDuel.me.avatar_url)) ||
            me.avatar_url || me.avatar;
        var opp = oppBrief || activeDuel.opp || {};
        var oppName = opp.username || opp.botName || tr('duel_tag_rival');
        var oppAvatar = opp.avatar || opp.avatar_url;
        els.rMe.innerHTML = resultSideHtml({ avatar_url: myAvatar, username: myName }, myName, myScore);
        els.rOpp.innerHTML = resultSideHtml({ avatar_url: oppAvatar, username: oppName }, oppName, oppScore);
    }

    // Local comparison shown when duel_completed hasn't arrived within 4s of
    // the player finishing — uses the opponent's latest duel_state score.
    function showFallbackResult() {
        if (!activeDuel || activeDuel.completed) return;
        activeDuel.completed = true;
        var my = Math.max(0, Math.round(activeDuel.myScore || 0));
        var opp = Math.max(0, Math.round(activeDuel.oppScore || 0));
        var outcome = my === opp ? 'draw' : (my > opp ? 'win' : 'loss');
        els.outcome.textContent = outcome === 'win' ? tr('duel_victory') : outcome === 'draw' ? tr('duel_draw') : tr('duel_defeat');
        els.outcome.className = 'duel-result-outcome ' + (outcome === 'win' ? 'duel-out-win' : outcome === 'draw' ? 'duel-out-draw' : 'duel-out-loss');
        fillResultPlayers(my, opp, null);
        els.rElo.innerHTML = '<span class="duel-elo-pending">' + tr('duel_finalizing') + '</span>';
        els.rStreak.textContent = profile ? trVars('duel_win_streak', { n: profile.winStreak || 0 }) : '';
        els.result.style.display = 'flex';
        els.hudTimer && (els.hudTimer.textContent = outcome === 'win' ? tr('duel_won') : outcome === 'draw' ? tr('duel_drawn') : tr('duel_lost'));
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
        // No early return on `completed`: a fallback "Finalizing…" card must
        // be upgraded IN PLACE to the authoritative ±RP + real avatars.
        clearTimeout(resultFallbackTimer);
        clearSuddenDeath();
        var mySideLetter = activeDuel.role; // 'a' | 'b'
        var myScore = mySideLetter === 'a' ? (d.scores ? d.scores.a : 0) : (d.scores ? d.scores.b : 0);
        var oppScore = mySideLetter === 'a' ? (d.scores ? d.scores.b : 0) : (d.scores ? d.scores.a : 0);
        var outcome = d.winnerSide === 'draw' ? 'draw' : (d.winnerSide === mySideLetter ? 'win' : 'loss');
        // The card's "RP" is rank_points (+25/-12), not internal matchmaking
        // ELO — prefer rankPointsDelta, then the authoritative profile diff.
        var rpDelta = d.rankPointsDelta != null ? d.rankPointsDelta : null;
        if (mySideLetter === 'b' && rpDelta != null) rpDelta = -rpDelta; // stored as player-A delta
        var prevRp = profile && profile.rankPoints != null ? profile.rankPoints : null;

        // Refetch profile for the fresh streak/RP after the update.
        var fresh = null;
        var refetchHeaders = authHeaders();
        if (refetchHeaders) try {
            var res = await fetch(API_BASE + '/api/duels/profile', { headers: refetchHeaders });
            var data = await res.json();
            if (data && data.success && data.profile) { fresh = data.profile; profile = data.profile; refreshProfilePill(); refreshHubPill(); }
        } catch (e) { /* keep stale profile */ }
        // K-factor depends on each player's own rating, so side deltas aren't
        // exact negations — prefer the authoritative profile diff.
        if (fresh && prevRp != null && fresh.rankPoints != null) rpDelta = fresh.rankPoints - prevRp;

        els.outcome.textContent = outcome === 'win' ? tr('duel_victory') : outcome === 'draw' ? tr('duel_draw') : tr('duel_defeat');
        els.outcome.className = 'duel-result-outcome ' + (outcome === 'win' ? 'duel-out-win' : outcome === 'draw' ? 'duel-out-draw' : 'duel-out-loss');
        fillResultPlayers(myScore || 0, oppScore || 0, d);
        els.rElo.innerHTML = rpDelta == null ? '' :
            '<span class="' + (rpDelta >= 0 ? 'duel-elo-pos' : 'duel-elo-neg') + '">' + (rpDelta >= 0 ? '+' : '') + rpDelta + ' RP</span>' +
            (fresh ? ' · ' + (fresh.rankPoints != null ? fresh.rankPoints : 0) + ' RP · ' + esc(fresh.tier) : '');
        els.rStreak.textContent = fresh ? trVars('duel_win_streak', { n: fresh.winStreak || 0 }) : '';
        els.result.style.display = 'flex';
        els.hudTimer && (els.hudTimer.textContent = outcome === 'win' ? tr('duel_won') : outcome === 'draw' ? tr('duel_drawn') : tr('duel_lost'));
        activeDuel.completed = true;
    }

    function onForfeit(d) {
        if (!activeDuel || !d || d.matchUuid !== activeDuel.matchUuid) return;
        toast(tr('duel_forfeited'));
    }

    function onAbandoned() {
        toast(tr('duel_abandoned'));
        isSearching = false;
        pendingSeq = 0;
        activeDuel = null;
        hideHud();
    }

    function onRematchRequest() {
        toast(tr('duel_rematch_toast'));
    }

    /* ── Result overlay actions ── */
    // Fresh rematch: fully tear down the finished match, then re-queue so the
    // player gets a brand-new opponent, avatar, and seed every time.
    function requeueFresh() {
        var game = (activeDuel && activeDuel.game) || activePendingGame;
        cleanup();
        if (game) startDuel(game);
    }

    function rematch() { requeueFresh(); }

    function closeResultAndExit() {
        if (els && els.result) els.result.style.display = 'none';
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
        // Invalidate any in-flight search and pending GO retries.
        searchSeq++;
        isSearching = false;
        pendingSeq = 0;
        lastStateEmit = 0;
        goBurstTimers.forEach(clearTimeout);
        goBurstTimers = [];
        clearTimeout(resultFallbackTimer);
        clearTimeout(vsTimer);
        if (duelChannel) { try { duelChannel.close(); } catch (e) { /* ignore */ } duelChannel = null; }
        // Match over (or torn down) — restore the portal back button.
        window.__smartokDuelActive = false;
        try { if (typeof window.showBackToGames === 'function') window.showBackToGames(); } catch (e) { /* ignore */ }
        hideRadar();
        hideHud();
        if (els.result) els.result.style.display = 'none';
        // Never leave a stale overlay mounted: the VS card is hidden only by
        // its 2s timer, so a teardown mid-card would otherwise cover the
        // whole site (fixed inset:0, z-index above the player overlay).
        if (els.vs) els.vs.style.display = 'none';
        // Belt-and-suspenders: the duel flex-column class must be gone even
        // if the HUD path was skipped (teardown during radar/VS).
        var playerOverlay = $(PLAYER_OVERLAY_ID);
        if (playerOverlay) playerOverlay.classList.remove('duel-active');
        // Leaving mid-match (result not yet completed server-side) tells the
        // engine to finalize now — a forfeit loss, or a normal completion
        // when our duel_result was already recorded.
        if (activeDuel && activeDuel.matchUuid && !activeDuel.completed && socket && socket.connected) {
            socket.emit('duel_abandon', { matchUuid: activeDuel.matchUuid });
        }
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

    /* ── ⚔️ 1v1 Ranked Arena (leaderboard + match history) ── */
    var arenaTab = 'lb';
    var arenaData = { lb: null, history: null, challenges: null };
    // ⚔️ Direct-challenge state — badge count, deep-link id waiting for auth,
    // and the challenge currently shown in the modal's incoming view.
    var pendingChallengeId = null;
    var incomingChallenge = null;
    var challengeGame = null; // catalog game the "Challenge a Friend" modal targets

    // 📤 Share rank — native share sheet on mobile, clipboard + toast on desktop.
    function shareText() {
        var p = profile || {};
        var tier = p.tier || tr('duel_unranked');
        var rp = p.rankPoints != null ? p.rankPoints : 0;
        var streak = p.winStreak || 0;
        return trVars('duel_share_text', { tier: tier, rp: rp, streak: streak });
    }
    function doShare() {
        var text = shareText();
        if (navigator.share) {
            navigator.share({ title: tr('duel_share_title'), text: text, url: 'https://edugames.smartok.app' })
                .catch(function () { /* user dismissed — non-fatal */ });
            return;
        }
        var done = function () { toast(tr('duel_copied')); };
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(done).catch(function () { fallbackCopy(text, done); });
        } else {
            fallbackCopy(text, done);
        }
    }
    function fallbackCopy(text, done) {
        try {
            var ta = document.createElement('textarea');
            ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
            document.body.appendChild(ta); ta.select();
            document.execCommand('copy'); document.body.removeChild(ta);
            done();
        } catch (e) { toast(trVars('duel_copy_failed', { text: text.slice(0, 60) })); }
    }

    // Circular opponent avatar for history rows — falls back to a colored
    // initial badge when the URL is missing or fails to load.
    function historyAvatarHtml(url, name) {
        var initial = esc(String(name || '?').trim().charAt(0).toUpperCase() || '?');
        var hue = (initial.charCodeAt(0) * 47) % 360;
        var badge = '<span class="duel-hist-avatar duel-hist-avatar-fallback" style="background:' +
            'hsl(' + hue + ',70%,45%)">' + initial + '</span>';
        if (!url) return badge;
        // Wrapper + sibling fallback: onerror only toggles display — no HTML
        // nested inside a quoted attribute (that caused the broken 2">vs markup).
        return '<span class="duel-hist-avatar-wrap">' +
            '<img class="duel-hist-avatar" src="' + esc(url) + '" alt="' + esc(name || '') + '" ' +
            'onerror="this.style.display=\'none\';var n=this.nextElementSibling;if(n)n.style.display=\'inline-flex\'">' +
            '<span class="duel-hist-avatar duel-hist-avatar-fallback" style="background:hsl(' + hue +
            ',70%,45%);display:none">' + initial + '</span>' +
            '</span>';
    }

    function authedGet(path) {
        var headers = authHeaders();
        if (!headers) return Promise.resolve(null);
        return fetch(API_BASE + path, { headers: headers })
            .then(function (r) {
                if (r.status === 401 || r.status === 403) { handleSessionExpired(); return null; }
                return r.json();
            })
            .catch(function () { return null; });
    }

    // Header pill next to the store badge — shows ELO when a profile exists.
    function refreshHubPill() {
        var pill = $('duel-hub-elo');
        if (!pill) return;
        pill.textContent = profile ? (profile.tier + ' · ' + (profile.rankPoints != null ? profile.rankPoints : 0)) : '';
    }

    function openArena() {
        ensureDom();
        if (!getToken() || !getUser()) {
            toast(tr('duel_arena_signin'));
            if (typeof window.openAuthModal === 'function') window.openAuthModal();
            return;
        }
        els.arena.style.display = 'flex';
        // 🎆 New Year event banner — Dec 30 – Jan 1 (UTC, recurring).
        var banner = $('duel-event-banner');
        if (banner) banner.style.display = isNewYearEventWindow() ? 'block' : 'none';
        renderArenaStats();
        loadArenaTab(arenaTab, true);
        refreshChallengeBadge(); // keeps the tab + hub badges fresh on open
    }
    function closeArena() { if (els.arena) els.arena.style.display = 'none'; }

    function switchArenaTab(tab) {
        arenaTab = tab;
        els.arena.querySelectorAll('.duel-tab').forEach(function (el) {
            el.classList.toggle('active', el.getAttribute('data-tab') === tab);
        });
        loadArenaTab(tab, false);
    }

    function renderArenaStats() {
        var p = profile;
        els.arenaTier.textContent = p ? p.tier : '—';
        els.arenaElo.textContent = p ? (p.rankPoints != null ? p.rankPoints : 0) + ' RP' : '— RP';
        if (p) {
            var total = (p.wins || 0) + (p.losses || 0) + (p.draws || 0);
            var winRate = total > 0 ? Math.round(((p.wins || 0) / total) * 100) : 0;
            els.arenaRecord.textContent = (p.wins || 0) + 'W · ' + (p.losses || 0) + 'L · ' + winRate + '%';
            els.arenaStreak.textContent = trVars('duel_streak_best', { w: p.winStreak || 0, b: p.bestWinStreak || 0 });
        } else {
            els.arenaRecord.textContent = '';
            els.arenaStreak.textContent = '';
        }
    }

    function loadArenaTab(tab, force) {
        var cached = arenaData[tab];
        if (cached && !force) { renderArenaList(tab, cached); return; }
        els.arenaList.innerHTML = '<div class="duel-arena-loading">' + tr('duel_loading') + '</div>';
        var path = tab === 'lb' ? '/api/duels/leaderboard'
            : tab === 'challenges' ? '/api/duels/challenges'
            : '/api/duels/history';
        authedGet(path).then(function (data) {
            if (!data || !data.success) {
                els.arenaList.innerHTML = '<div class="duel-arena-loading">' +
                    esc((data && data.message) || tr('duel_load_failed')) + '</div>';
                return;
            }
            arenaData[tab] = tab === 'lb' ? (data.leaderboard || [])
                : tab === 'challenges' ? (data.challenges || [])
                : (data.history || []);
            renderArenaList(tab, arenaData[tab]);
        });
    }

    function renderArenaList(tab, rows) {
        if (!rows || !rows.length) {
            els.arenaList.innerHTML = '<div class="duel-arena-loading">' +
                (tab === 'challenges' ? tr('duel_empty_challenges') : tr('duel_empty_history')) + '</div>';
            return;
        }
        var me = getUser() || {};
        var myId = me.id != null ? String(me.id) : (profile && profile.userId != null ? String(profile.userId) : null);
        var html = '';
        if (tab === 'lb') {
            rows.forEach(function (r) {
                var isMe = myId && String(r.userId) === myId;
                html += '<div class="duel-lb-row' + (isMe ? ' duel-lb-me' : '') + '">' +
                    '<span class="duel-lb-rank">#' + r.rank + '</span>' +
                    avatarHtml({ avatar_url: r.avatar, username: r.username }, 'duel-lb-avatar') +
                    '<span class="duel-lb-name">' + esc(r.username || tr('duel_player')) + '</span>' +
                    '<span class="duel-lb-tier">' + esc(r.tier || '') + '</span>' +
                    '<span class="duel-lb-elo">' + (r.rankPoints != null ? r.rankPoints : 0) + '</span>' +
                    '<span class="duel-lb-wl">' + (r.wins || 0) + 'W/' + (r.losses || 0) + 'L</span>' +
                    '</div>';
            });
        } else if (tab === 'challenges') {
            rows.forEach(function (c) {
                var mine = iAmChallenger(c);
                var other = otherUser(c);
                var otherName = (other && (other.username || other.name)) || tr('duel_player');
                var gameTitle = challengeGameTitle(c.gameId);
                var status = c.status === 'accepted' ? tr('duel_status_accepted')
                    : (c.status === 'pending' ? tr('duel_status_pending') : String(c.status || ''));
                var actions = '';
                if (!mine && c.status === 'pending') {
                    actions = '<button class="duel-btn duel-btn-primary duel-ch-act" data-ch-id="' + c.id + '" data-ch-action="accept">' + tr('duel_accept') + '</button>' +
                        '<button class="duel-btn duel-btn-ghost duel-ch-act" data-ch-id="' + c.id + '" data-ch-action="decline">' + tr('duel_decline') + '</button>';
                } else if (mine && c.status === 'accepted' && !c.matchUuid) {
                    actions = '<button class="duel-btn duel-btn-primary duel-ch-act" data-ch-id="' + c.id + '" data-ch-action="start">' + tr('duel_start_duel') + '</button>';
                } else if (mine && c.status === 'accepted') {
                    actions = '<span class="duel-ch-wait">' + tr('duel_starting') + '</span>';
                } else if (!mine && c.status === 'accepted') {
                    actions = '<span class="duel-ch-wait">' + tr('duel_accepted_starting') + '</span>';
                } else if (mine && c.status === 'pending') {
                    actions = '<span class="duel-ch-wait">' + trVars('duel_waiting_for', { name: esc(otherName) }) + '</span>';
                }
                html += '<div class="duel-hist-row duel-ch-row">' +
                    avatarHtml({ avatar_url: other && other.avatar, username: otherName }, 'duel-lb-avatar') +
                    '<div class="duel-ch-main">' +
                    '<div class="duel-ch-line">' +
                    (mine ? tr('duel_ch_you') : trVars('duel_ch_them', { name: esc(otherName) })) +
                    ' <b>' + esc(gameTitle) + '</b></div>' +
                    '<div class="duel-ch-sub">' + esc(status) + '</div>' +
                    '</div><div class="duel-ch-actions">' + actions + '</div></div>';
            });
        } else {
            rows.forEach(function (r) {
                var outcome = r.won ? 'win' : (r.drawn ? 'draw' : 'loss');
                var opp = r.opponentUsername || tagFor(r.opponentType === 'bot' ? 'bot' : r.opponentType === 'ghost' ? 'ghost' : 'live');
                var d = r.eloDelta;
                html += '<div class="duel-hist-row">' +
                    '<div class="duel-hist-top"><span class="duel-hist-game">' + esc(r.gameId || 'game') + '</span>' +
                    '<span class="duel-hist-badge duel-hist-' + outcome + '">' +
                    (outcome === 'win' ? tr('duel_outcome_win') : outcome === 'draw' ? tr('duel_outcome_draw') : tr('duel_outcome_loss')) + '</span></div>' +
                    '<div class="duel-hist-sub duel-hist-sub-opp">' + historyAvatarHtml(r.opponentAvatar, opp) +
                    tr('duel_vs_prefix') + esc(opp) + ' · ' + tagFor(r.opponentType === 'bot' ? 'bot' : r.opponentType === 'ghost' ? 'ghost' : 'live') +
                    ' · ' + (r.myScore || 0) + '—' + (r.opponentScore || 0) +
                    (d == null ? '' : ' · <b class="' + (d >= 0 ? 'duel-elo-pos' : 'duel-elo-neg') + '">' + (d >= 0 ? '+' : '') + d + ' RP</b>') +
                    '</div></div>';
            });
        }
        els.arenaList.innerHTML = html;
    }

    /* ── ⚔️ Direct 1v1 Challenges ──
       Mirrors SmarTokApp/services/socket.ts + DuelArenaModal.tsx:
       GET /api/duels/challenges → incoming/outgoing rows; respond accept may
       start the match immediately (server emits duel_matched to both
       sockets); challenger launches accepted matches via /challenges/:id/start. */
    function authedPost(path, body) {
        var headers = authHeaders();
        if (!headers) return Promise.resolve(null);
        headers['Content-Type'] = 'application/json';
        return fetch(API_BASE + path, {
            method: 'POST', headers: headers, body: JSON.stringify(body || {})
        }).then(function (r) { return r.json().catch(function () { return null; }); })
          .catch(function () { return null; });
    }

    function iAmChallenger(ch) {
        var me = getUser() || {};
        var myId = me.id != null ? String(me.id) : (profile && profile.userId != null ? String(profile.userId) : null);
        return myId != null && ch && ch.challenger && String(ch.challenger.userId) === myId;
    }
    // NOTE: backend `direction` is inverted (challenger → 'incoming') —
    // always derive the caller's role from challenger.userId instead.
    function otherUser(ch) {
        return iAmChallenger(ch) ? (ch.opponent || {}) : (ch.challenger || {});
    }
    function challengeGameTitle(gameId) {
        var g = findCatalogGame(gameId);
        return g && g.title ? g.title : humanizeGameId(gameId);
    }
    function humanizeGameId(id) {
        return String(id || '').replace(/[-_]+/g, ' ').replace(/\b\w/g, function (c) { return c.toUpperCase(); });
    }

    function fetchChallenges() {
        return authedGet('/api/duels/challenges').then(function (data) {
            return data && data.success && Array.isArray(data.challenges) ? data.challenges : [];
        });
    }

    // Actionable = incoming pending (Accept/Decline) + outgoing accepted
    // waiting on my Start — identical rule to SmartGamesScreen.
    function refreshChallengeBadge() {
        if (!getToken()) { setChallengeBadge(0); return Promise.resolve(0); }
        return fetchChallenges().then(function (list) {
            var actionable = list.filter(function (c) {
                var mine = iAmChallenger(c);
                return (!mine && c.status === 'pending') ||
                       (mine && c.status === 'accepted' && !c.matchUuid);
            }).length;
            setChallengeBadge(actionable);
            return actionable;
        }).catch(function () { return 0; });
    }
    function setChallengeBadge(n) {
        // Tab badge inside the Arena modal.
        if (els && els.tabChBadge) {
            els.tabChBadge.textContent = n > 9 ? '9+' : String(n);
            els.tabChBadge.style.display = n > 0 ? 'inline-block' : 'none';
        }
        // Bubble on the header 🏆 Arena button.
        var hub = $('duel-hub-btn');
        if (hub) {
            var b = $('duel-hub-ch-badge');
            if (!b) {
                b = document.createElement('span');
                b.id = 'duel-hub-ch-badge';
                b.className = 'hub-ch-badge';
                hub.appendChild(b);
            }
            b.textContent = n > 9 ? '9+' : String(n);
            b.style.display = n > 0 ? 'inline-flex' : 'none';
        }
    }

    function respondChallenge(id, action) {
        // Accept must land while our socket is live — duel_matched fires
        // immediately server-side when both players are online.
        var run = function () {
            authedPost('/api/duels/challenges/' + id + '/respond', { action: action }).then(function (res) {
                if (!res || !res.success) {
                    toast((res && res.message) || tr('duel_could_not_update'));
                } else if (action === 'accept') {
                    toast(res.started ? tr('duel_match_starting') : tr('duel_accepted_waiting'));
                    // REST returns the caller's duel_matched payload inline —
                    // inject it so the match launches even if the socket copy
                    // is missed (socket emit deduped by matchUuid).
                    if (res.match) onMatched(res.match);
                }
                arenaData.challenges = null;
                refreshChallengeBadge();
                if (arenaTab === 'challenges') loadArenaTab('challenges', true);
            });
        };
        if (action === 'accept') {
            ensureSocket().then(run).catch(run);
        } else {
            run();
        }
    }

    function startAcceptedChallenge(id) {
        authedPost('/api/duels/challenges/' + id + '/start', {}).then(function (res) {
            if (!res || !res.success) {
                toast((res && res.message) || tr('duel_match_no_start'));
            } else {
                toast(tr('duel_match_starting'));
                if (res.match) onMatched(res.match);
            }
            arenaData.challenges = null;
            refreshChallengeBadge();
            if (arenaTab === 'challenges') loadArenaTab('challenges', true);
        });
    }

    /* ── Challenge a Friend modal ── */
    function openChallengeModal(game) {
        if (!getToken() || !getUser()) {
            toast(tr('duel_signin_challenge'));
            if (typeof window.openAuthModal === 'function') window.openAuthModal();
            return;
        }
        ensureDom();
        challengeGame = game || null;
        incomingChallenge = null;
        if (els.chTitle) els.chTitle.textContent = tr('duel_ch_title') +
            (game && game.title ? ' — ' + game.title : '');
        els.chSearchWrap.style.display = '';
        els.chIncoming.style.display = 'none';
        els.chSent.style.display = 'none';
        els.chResults.innerHTML = '';
        els.chInput.value = '';
        els.chModal.style.display = 'flex';
    }
    function closeChallengeModal() {
        if (els && els.chModal) els.chModal.style.display = 'none';
        incomingChallenge = null;
    }

    function searchChallengeUsers() {
        var q = (els.chInput.value || '').trim();
        if (q.length < 2) { toast(tr('duel_type_2')); return; }
        els.chResults.innerHTML = '<div class="duel-arena-loading">' + tr('duel_searching_users') + '</div>';
        var headers = authHeaders();
        fetch(API_BASE + '/api/users/search?q=' + encodeURIComponent(q), { headers: headers })
            .then(function (r) { return r.json(); })
            .then(function (data) {
                var users = data && data.success && Array.isArray(data.users) ? data.users : [];
                var me = getUser() || {};
                users = users.filter(function (u) { return String(u.id) !== String(me.id); });
                if (!users.length) {
                    els.chResults.innerHTML = '<div class="duel-arena-loading">' + tr('duel_no_players') + '</div>';
                    return;
                }
                var html = '';
                users.forEach(function (u) {
                    html += '<div class="duel-ch-user" data-uid="' + esc(u.id) + '">' +
                        avatarHtml({ avatar_url: u.avatar_url, username: u.username || u.name }, 'duel-lb-avatar') +
                        '<span class="duel-ch-user-name">' + esc(u.username || u.name || tr('duel_player')) + '</span>' +
                        '<button class="duel-btn duel-btn-primary duel-ch-send" data-uid="' + esc(u.id) + '">⚔️</button>' +
                        '</div>';
                });
                els.chResults.innerHTML = html;
            })
            .catch(function () {
                els.chResults.innerHTML = '<div class="duel-arena-loading">' + tr('duel_search_failed') + '</div>';
            });
    }

    // Delegated send — ⚔️ button inside a search-result row.
    // (Bound once in ensureDom via chResults listener below.)
    function sendChallengeTo(opponentId) {
        var gameId = (challengeGame && challengeGame.id) ? challengeGame.id : 'random';
        authedPost('/api/duels/challenge', { opponentId: parseInt(opponentId, 10), gameId: gameId })
            .then(function (res) {
                if (!res || !res.success || !res.challenge) {
                    toast((res && res.message) || tr('duel_could_not_send'));
                    return;
                }
                var link = 'https://edugames.smartok.app/?challenge=' + res.challenge.id;
                els.chSent.innerHTML =
                    '<div class="duel-ch-sent-title">' + tr('duel_ch_sent_title') + '</div>' +
                    '<div class="duel-ch-link">' + esc(link) + '</div>' +
                    '<button class="duel-btn duel-btn-ghost" id="duel-ch-copy">' + tr('duel_ch_copy_link') + '</button>';
                els.chSent.style.display = 'block';
                var copyBtn = $('duel-ch-copy');
                if (copyBtn) copyBtn.addEventListener('click', function () {
                    var done = function () { toast(tr('duel_ch_invite_copied')); };
                    if (navigator.clipboard && navigator.clipboard.writeText) {
                        navigator.clipboard.writeText(link).then(done).catch(function () { fallbackCopy(link, done); });
                    } else {
                        fallbackCopy(link, done);
                    }
                });
                refreshChallengeBadge();
            });
    }

    /* ── Incoming challenge prompt (deep link + arena row reuse) ── */
    function showIncomingChallengePrompt(ch) {
        ensureDom();
        incomingChallenge = ch;
        var other = otherUser(ch);
        var name = (other && (other.username || other.name)) || tr('duel_a_player');
        els.chTitle.textContent = trVars('duel_ch_incoming_title', { name: name });
        els.chSearchWrap.style.display = 'none';
        els.chSent.style.display = 'none';
        els.chIncoming.style.display = 'block';
        els.chIncomingText.textContent = trVars('duel_ch_incoming_sub', { game: challengeGameTitle(ch.gameId) });
        els.chModal.style.display = 'flex';
    }

    function respondToIncoming(accept) {
        var ch = incomingChallenge;
        closeChallengeModal();
        if (!ch) return;
        respondChallenge(ch.id, accept ? 'accept' : 'decline');
    }

    /* ── ?challenge=<id> deep link ── */
    function handleChallengeParam() {
        var id = null;
        try {
            id = new URLSearchParams(window.location.search).get('challenge');
        } catch (e) { /* older browser */ }
        if (!id) {
            var m = window.location.href.match(/[?&]challenge=(\d+)/);
            id = m ? m[1] : null;
        }
        if (!id) return;
        // Strip the param so a refresh doesn't re-prompt.
        try {
            var u = new URL(window.location.href);
            u.searchParams.delete('challenge');
            window.history.replaceState(null, '', u.pathname + u.search + u.hash);
        } catch (e) { /* non-fatal */ }
        pendingChallengeId = String(id);
        maybeHandlePendingChallenge();
    }

    function maybeHandlePendingChallenge() {
        if (!pendingChallengeId) return;
        if (!getToken() || !getUser()) {
            // Guests get the auth modal; the id stays pending and is retried
            // on the next fetchProfile/init pass after login.
            if (typeof window.openAuthModal === 'function') window.openAuthModal();
            return;
        }
        var id = pendingChallengeId;
        pendingChallengeId = null;
        // Socket first — duel_matched fires the instant the opponent accepts.
        ensureSocket().catch(function () { /* offline — challenges still work via REST */ });
        fetchChallenges().then(function (list) {
            var ch = null;
            list.forEach(function (c) { if (String(c.id) === id) ch = c; });
            if (!ch) { toast(tr('duel_not_found')); return; }
            var mine = iAmChallenger(ch);
            if (!mine && ch.status === 'pending') {
                showIncomingChallengePrompt(ch);
            } else if (ch.status === 'accepted') {
                toast(mine ? tr('duel_waiting_opp_start') : tr('duel_challenge_accepted_starting'));
            } else {
                toast(tr('duel_no_longer_pending'));
            }
        });
    }

    /* ── Public API ── */
    window.DuelClient = {
        startDuel: startDuel,
        handleGameMessage: onGameMessage,
        cleanup: cleanup,
        onGameReload: onGameReload,
        refreshProfilePill: refreshProfilePill,
        fetchProfile: fetchProfile,
        openArena: openArena,
        getProfile: function () { return profile; },
        isDuelable: isDuelable,
        duelBtnLabel: duelBtnLabel,
        randomDuelLabel: randomDuelLabel,
        openChallengeModal: openChallengeModal,
        refreshChallengeBadge: refreshChallengeBadge,
        handleChallengeParam: handleChallengeParam,
        // ⚔️ Notification-center actions — accept/start a challenge by id.
        // Both inject the REST match payload via onMatched internally.
        respondChallenge: respondChallenge,
        startChallenge: startAcceptedChallenge,
        fetchChallenges: fetchChallenges
    };
    // Direct window 'message' listener for DUEL_* frames — complements the
    // app.js forwarder and survives any event.source equality quirks across
    // frame boundaries. handleGameMessage/onGameMessage is idempotent
    // (resultSent / completed guards) so duplicates are harmless.
    if (!bridgeBound) {
        bridgeBound = true;
        window.addEventListener('message', function (ev) {
            var d = ev && ev.data;
            if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) { return; } }
            if (d && typeof d === 'object' && typeof d.type === 'string' && d.type.indexOf('DUEL_') === 0) {
                onGameMessage(d);
            }
        });
    }
    refreshProfilePill();
    refreshHubPill();
    fetchProfile(); // warm the RP pill for card badges + hub
    // ⚔️ Direct challenges — badge + ?challenge=<id> deep link. Socket goes
    // up for signed-in users so challenge lifecycle events and incoming
    // duel_matched payloads arrive without waiting for a queue search.
    if (getToken() && getUser()) {
        ensureSocket().catch(function () { /* offline — REST paths still work */ });
        refreshChallengeBadge();
    }
    handleChallengeParam();
    // 🏆 Ranked Arena entry point in the header.
    var hubBtn = $('duel-hub-btn');
    if (hubBtn) hubBtn.addEventListener('click', openArena);
    // 🎲 Random Duel quick-match — server resolves one deterministic game.
    var rndBtn = $('duel-random-btn');
    if (rndBtn) {
        rndBtn.textContent = randomDuelLabel();
        rndBtn.addEventListener('click', function () {
            startDuel({ id: 'random', title: randomDuelLabel() });
        });
    }
})();
