// notifications.js — 🔔 In-app notification center for edugames.smartok.app
// Self-contained: bell badge in the top bar + modal fed by
// GET /api/notifications, live-updated via the 'smartok:new_notification'
// window event dispatched by duel-client.js's socket handler.
// Duel rows join notifications.target_id (= challenge id) against the live
// /api/duels/challenges list to render Accept / Decline / Start Duel inline.
(function () {
    'use strict';

    var API_BASE = 'https://smartok-backend.onrender.com';
    var TOKEN_KEY = 'userToken';
    var USER_KEY = 'userData';

    var state = {
        unread: 0,
        items: [],
        challenges: [], // live duel_challenges rows (pending / accepted-unstarted)
        open: false,
        busy: false,
    };

    function getToken() { try { return localStorage.getItem(TOKEN_KEY); } catch (e) { return null; } }
    function getUser() {
        try { return JSON.parse(localStorage.getItem(USER_KEY) || 'null'); } catch (e) { return null; }
    }
    function authHeaders() {
        var t = getToken();
        return t ? { 'Authorization': 'Bearer ' + t, 'Content-Type': 'application/json' } : null;
    }
    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function timeAgo(iso) {
        var t = Date.parse(iso);
        if (!t) return '';
        var s = Math.max(0, Math.floor((Date.now() - t) / 1000));
        if (s < 60) return 'now';
        if (s < 3600) return Math.floor(s / 60) + 'm';
        if (s < 86400) return Math.floor(s / 3600) + 'h';
        return Math.floor(s / 86400) + 'd';
    }
    function notifIcon(type) {
        if (type === 'duel_challenge' || type === 'duel_accepted') return '⚔️';
        if (type === 'follow' || type === 'follow_request' || type === 'follow_accepted') return '👤';
        if (type === 'like_video' || type === 'like_post') return '❤️';
        if (type && (type.indexOf('comment') === 0 || type.indexOf('reply') === 0 || type.indexOf('mention') === 0)) return '💬';
        if (type === 'new_video' || type === 'new_post') return '📝';
        if (type === 'security_login') return '🛡️';
        return '🔔';
    }

    /* ── API ── */
    function apiGet(path) {
        var h = authHeaders();
        if (!h) return Promise.resolve(null);
        return fetch(API_BASE + path, { headers: h })
            .then(function (r) { return r.json().catch(function () { return null; }); })
            .catch(function () { return null; });
    }
    function apiSend(method, path) {
        var h = authHeaders();
        if (!h) return Promise.resolve(null);
        return fetch(API_BASE + path, { method: method, headers: h })
            .then(function (r) { return r.json().catch(function () { return null; }); })
            .catch(function () { return null; });
    }

    function fetchUnread() {
        if (!getToken()) { setBadge(0); return Promise.resolve(0); }
        return apiGet('/api/notifications/unread-count').then(function (d) {
            var n = d && d.success ? (parseInt(d.count, 10) || 0) : 0;
            setBadge(n);
            return n;
        });
    }
    function setBadge(n) {
        state.unread = n;
        var b = document.getElementById('notif-bell-badge');
        if (!b) return;
        b.textContent = n > 9 ? '9+' : String(n);
        b.style.display = n > 0 ? 'inline-flex' : 'none';
    }

    function fetchAll() {
        if (!getToken()) return Promise.resolve();
        return Promise.all([
            apiGet('/api/notifications'),
            // Live challenges let duel rows resolve status + direction.
            (window.DuelClient && window.DuelClient.fetchChallenges
                ? window.DuelClient.fetchChallenges().catch(function () { return []; })
                : Promise.resolve([])),
        ]).then(function (res) {
            var data = res[0];
            state.items = (data && data.success && Array.isArray(data.notifications))
                ? data.notifications : [];
            state.challenges = Array.isArray(res[1]) ? res[1] : [];
            if (state.open) renderList();
        });
    }

    /* ── Challenge join ── */
    function myIdStr() {
        var u = getUser() || {};
        return u.id != null ? String(u.id) : null;
    }
    function challengeFor(notif) {
        var cid = Number(notif && (notif.target_id || notif.targetId));
        if (!Number.isInteger(cid)) return null;
        for (var i = 0; i < state.challenges.length; i++) {
            if (Number(state.challenges[i].id) === cid) return state.challenges[i];
        }
        return null;
    }
    function iAmChallenger(ch) {
        var me = myIdStr();
        return me != null && ch && ch.challenger && String(ch.challenger.userId) === me;
    }
    function challengeGameTitle(gameId) {
        if (window.DuelClient && typeof window.duelIsDuelable === 'function') { /* catalog lookup best-effort */ }
        return String(gameId || '').replace(/[-_]+/g, ' ').replace(/\b\w/g, function (c) { return c.toUpperCase(); }) || 'Duel';
    }

    /* ── Actions ── */
    function markRead(id) {
        apiSend('PUT', '/api/notifications/' + id + '/read').then(fetchUnread).catch(function () {});
        var it = state.items.find(function (n) { return Number(n.id) === Number(id); });
        if (it) it.is_read = true;
    }

    function duelAction(notif, action) {
        // action: 'accept' | 'decline' | 'start'
        var ch = challengeFor(notif);
        var cid = ch ? Number(ch.id) : Number(notif.target_id || notif.targetId);
        markRead(notif.id);
        var dc = window.DuelClient;
        if (!dc || !Number.isInteger(cid)) { closeModal(); return; }
        state.busy = true;
        var p;
        if (action === 'decline') p = dc.respondChallenge(cid, 'decline');
        else if (action === 'start') p = dc.startChallenge(cid);
        else p = dc.respondChallenge(cid, 'accept');
        Promise.resolve(p).catch(function () {}).then(function () {
            state.busy = false;
            closeModal();
            fetchUnread();
            if (dc.refreshChallengeBadge) dc.refreshChallengeBadge();
        });
    }

    function onItemTap(notif) {
        if (state.busy) return;
        if (notif.type === 'duel_challenge') {
            var ch = challengeFor(notif);
            // Still pending & I'm the opponent → tap accepts + launches.
            if (ch && ch.status === 'pending' && !iAmChallenger(ch)) {
                duelAction(notif, 'accept');
                return;
            }
        } else if (notif.type === 'duel_accepted') {
            var ch2 = challengeFor(notif);
            // Accepted, unstarted, and I'm the challenger → tap starts.
            if (ch2 && ch2.status === 'accepted' && !ch2.matchUuid && iAmChallenger(ch2)) {
                duelAction(notif, 'start');
                return;
            }
        }
        markRead(notif.id);
        if (state.open) renderList();
    }

    /* ── Render ── */
    function renderBadgeDot() { /* unread dot rendered per-row */ }

    function renderList() {
        var list = document.getElementById('notif-list');
        var empty = document.getElementById('notif-empty');
        var unreadCount = document.getElementById('notif-unread-count');
        if (!list) return;
        var unread = state.items.filter(function (n) { return !n.is_read; }).length;
        if (unreadCount) unreadCount.textContent = unread > 0 ? unread + ' unread' : '';
        if (!state.items.length) {
            list.innerHTML = '';
            if (empty) empty.style.display = 'block';
            return;
        }
        if (empty) empty.style.display = 'none';
        var me = myIdStr();
        list.innerHTML = state.items.map(function (n) {
            var actor = n.actor_username || n.actor_name || 'Someone';
            var avatar = n.actor_avatar || n.image_url || '';
            var unreadCls = n.is_read ? '' : ' notif-item-unread';
            var avatarHtml = avatar
                ? '<img class="notif-avatar" src="' + esc(avatar) + '" alt="" loading="lazy" onerror="this.style.display=\'none\'">'
                : '<div class="notif-avatar notif-avatar-fallback">' + esc(String(actor).charAt(0).toUpperCase() || '?') + '</div>';

            // Duel quick actions — only while the challenge is still live.
            var actions = '';
            var ch = challengeFor(n);
            if (n.type === 'duel_challenge' && ch && ch.status === 'pending' && !iAmChallenger(ch)) {
                var oppName = esc(((ch.opponent && ch.opponent.username) || actor));
                actions =
                    '<div class="notif-actions">' +
                    '<button class="notif-btn notif-btn-accept" data-notif-id="' + n.id + '" data-act="accept">Accept</button>' +
                    '<button class="notif-btn notif-btn-decline" data-notif-id="' + n.id + '" data-act="decline">Decline</button>' +
                    '</div>' +
                    '<div class="notif-sub">⚔️ ' + esc(challengeGameTitle(ch.gameId)) + ' vs ' + oppName + '</div>';
            } else if (n.type === 'duel_accepted' && ch && ch.status === 'accepted' && !ch.matchUuid && iAmChallenger(ch)) {
                var opp2 = esc(((ch.opponent && ch.opponent.username) || 'them'));
                actions =
                    '<div class="notif-actions">' +
                    '<button class="notif-btn notif-btn-start" data-notif-id="' + n.id + '" data-act="start">▶ Start Duel</button>' +
                    '</div>' +
                    '<div class="notif-sub">⚔️ ' + esc(challengeGameTitle(ch.gameId)) + ' vs ' + opp2 + ' — accepted, ready when you are</div>';
            } else if (n.type === 'duel_challenge' || n.type === 'duel_accepted') {
                actions = '<div class="notif-sub">⚔️ Duel challenge</div>';
            }

            return '<div class="notif-item' + unreadCls + '" data-notif-id="' + n.id + '" data-notif-type="' + esc(n.type) + '">' +
                '<div class="notif-icon">' + notifIcon(n.type) + '</div>' +
                avatarHtml +
                '<div class="notif-body">' +
                '<div class="notif-text"><b>' + esc(actor) + '</b> ' + esc(n.message || '') + '</div>' +
                actions +
                '<div class="notif-time">' + timeAgo(n.created_at) + '</div>' +
                '</div>' +
                '</div>';
        }).join('');

        // Wire row taps + action buttons.
        list.querySelectorAll('.notif-item').forEach(function (el) {
            el.addEventListener('click', function (ev) {
                if (ev.target.closest('.notif-actions')) return; // buttons handle themselves
                var id = Number(el.getAttribute('data-notif-id'));
                var type = el.getAttribute('data-notif-type');
                var notif = state.items.find(function (x) { return Number(x.id) === id; });
                if (notif) onItemTap(notif);
            });
        });
        list.querySelectorAll('.notif-btn').forEach(function (btn) {
            btn.addEventListener('click', function (ev) {
                ev.stopPropagation();
                if (state.busy) return;
                var id = Number(btn.getAttribute('data-notif-id'));
                var act = btn.getAttribute('data-act');
                var notif = state.items.find(function (x) { return Number(x.id) === id; });
                if (notif) duelAction(notif, act);
            });
        });
    }

    /* ── Modal DOM ── */
    function ensureModal() {
        if (document.getElementById('notif-modal')) return;
        var overlay = document.createElement('div');
        overlay.id = 'notif-modal';
        overlay.className = 'notif-modal';
        overlay.style.display = 'none';
        overlay.innerHTML =
            '<div class="notif-sheet">' +
            '<div class="notif-head">' +
            '<span class="notif-title">Notifications</span>' +
            '<span class="notif-unread-count" id="notif-unread-count"></span>' +
            '<button class="notif-close" id="notif-close" aria-label="Close">✕</button>' +
            '</div>' +
            '<div class="notif-toolbar">' +
            '<button class="notif-readall" id="notif-readall">Mark all read</button>' +
            '</div>' +
            '<div class="notif-list" id="notif-list"></div>' +
            '<div class="notif-empty" id="notif-empty" style="display:none">No notifications yet</div>' +
            '</div>';
        document.body.appendChild(overlay);

        overlay.addEventListener('click', function (ev) {
            if (ev.target === overlay) closeModal();
        });
        document.getElementById('notif-close').addEventListener('click', closeModal);
        document.getElementById('notif-readall').addEventListener('click', function () {
            apiSend('PUT', '/api/notifications/read-all').then(function () {
                state.items.forEach(function (n) { n.is_read = true; });
                setBadge(0);
                renderList();
            });
        });
    }

    function openModal() {
        ensureModal();
        state.open = true;
        document.getElementById('notif-modal').style.display = 'flex';
        document.getElementById('notif-list').innerHTML = '<div class="notif-loading">Loading…</div>';
        fetchAll();
        fetchUnread();
    }
    function closeModal() {
        state.open = false;
        var m = document.getElementById('notif-modal');
        if (m) m.style.display = 'none';
    }

    /* ── Init ── */
    function init() {
        var bell = document.getElementById('notif-bell-btn');
        if (!bell) return;
        bell.addEventListener('click', function () {
            if (state.open) closeModal(); else openModal();
        });
        // Badge refresh: live socket event + window focus + interval fallback.
        window.addEventListener('smartok:new_notification', function () { fetchUnread(); });
        window.addEventListener('focus', function () { fetchUnread(); });
        document.addEventListener('visibilitychange', function () {
            if (!document.hidden) fetchUnread();
        });
        fetchUnread();
        setInterval(fetchUnread, 60000);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
