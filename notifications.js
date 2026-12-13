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
    // 🌐 UI strings follow the active EduGames language (app.js tr());
    // English fallback comes free inside tr(). {var} placeholders are
    // interpolated by trVars — game titles themselves stay English.
    function tr(key) {
        return (typeof window.tr === 'function') ? window.tr(key) : key;
    }
    function trVars(key, vars) {
        var s = tr(key);
        if (vars) {
            Object.keys(vars).forEach(function (k) {
                s = String(s).split('{' + k + '}').join(String(vars[k]));
            });
        }
        return s;
    }
    // notifications.metadata arrives as JSONB (object) — normalize for
    // safe field access on duel rows (senderUsername/gameName/…).
    function notifMeta(n) {
        var m = n && n.metadata;
        if (typeof m === 'string') {
            try { m = JSON.parse(m); } catch (e) { m = null; }
        }
        return (m && typeof m === 'object') ? m : {};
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
        if (unreadCount) unreadCount.textContent = unread > 0 ? trVars('notif_unread', { count: unread }) : '';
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

            // ⚔️ Duel rows re-localize client-side via notifications.metadata
            // — the stored message is only a send-time snapshot.
            var isDuel = n.type === 'duel_challenge' || n.type === 'duel_accepted';
            var meta = isDuel ? notifMeta(n) : {};
            var duelText = (isDuel && meta.senderUsername && meta.gameName)
                ? trVars(n.type === 'duel_challenge' ? 'notif_duel_challenge' : 'notif_duel_accepted',
                    { user: meta.senderUsername, game: meta.gameName })
                : null;

            // Duel quick actions — only while the challenge is still live.
            var actions = '';
            var ch = challengeFor(n);
            if (n.type === 'duel_challenge' && ch && ch.status === 'pending' && !iAmChallenger(ch)) {
                actions =
                    '<div class="notif-actions">' +
                    '<button class="notif-btn notif-btn-accept" data-notif-id="' + n.id + '" data-act="accept">' + esc(tr('notif_accept')) + '</button>' +
                    '<button class="notif-btn notif-btn-decline" data-notif-id="' + n.id + '" data-act="decline">' + esc(tr('notif_decline')) + '</button>' +
                    '</div>' +
                    '<div class="notif-sub">' + esc(trVars('notif_duel_sub', { game: challengeGameTitle(ch.gameId), opp: ((ch.opponent && ch.opponent.username) || actor) })) + '</div>';
            } else if (n.type === 'duel_accepted' && ch && ch.status === 'accepted' && !ch.matchUuid && iAmChallenger(ch)) {
                actions =
                    '<div class="notif-actions">' +
                    '<button class="notif-btn notif-btn-start" data-notif-id="' + n.id + '" data-act="start">' + esc(tr('notif_start_duel')) + '</button>' +
                    '</div>' +
                    '<div class="notif-sub">' + esc(trVars('notif_duel_accepted_sub', { game: challengeGameTitle(ch.gameId), opp: ((ch.opponent && ch.opponent.username) || 'them') })) + '</div>';
            } else if (isDuel) {
                actions = '<div class="notif-sub">' + esc(tr('notif_duel_fallback')) + '</div>';
            }

            var textHtml = duelText
                ? esc(duelText) // duel templates already embed {user} — no actor prefix
                : '<b>' + esc(actor) + '</b> ' + esc(n.message || '');

            return '<div class="notif-item' + unreadCls + '" data-notif-id="' + n.id + '" data-notif-type="' + esc(n.type) + '">' +
                '<div class="notif-icon">' + notifIcon(n.type) + '</div>' +
                avatarHtml +
                '<div class="notif-body">' +
                '<div class="notif-text">' + textHtml + '</div>' +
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
            '<span class="notif-title" id="notif-title"></span>' +
            '<span class="notif-unread-count" id="notif-unread-count"></span>' +
            '<button class="notif-close" id="notif-close" aria-label="Close">✕</button>' +
            '</div>' +
            '<div class="notif-toolbar">' +
            '<button class="notif-readall" id="notif-readall"></button>' +
            '</div>' +
            '<div class="notif-list" id="notif-list"></div>' +
            '<div class="notif-empty" id="notif-empty" style="display:none"></div>' +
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
        // Re-localize chrome on every open — the active language may have
        // changed since the modal DOM was first built.
        var titleEl = document.getElementById('notif-title');
        var readAllEl = document.getElementById('notif-readall');
        var emptyEl = document.getElementById('notif-empty');
        if (titleEl) titleEl.textContent = tr('notif_title');
        if (readAllEl) readAllEl.textContent = tr('notif_mark_all');
        if (emptyEl) emptyEl.textContent = tr('notif_empty');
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
