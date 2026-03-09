/* SPV_LIVEKIT_SDK_LOADER */
async function spvLoadLiveKitSdkOnce() {
  try {
    if (window.LivekitClient) return true;

    // déjà en cours ?
    if (window.__SPV_LK_LOADING__) return await window.__SPV_LK_LOADING__;

    window.__SPV_LK_LOADING__ = new Promise((resolve) => {
      const id = "spv-livekit-sdk";
      if (document.getElementById(id)) return resolve(true);

      const s = document.createElement("script");
      s.id = id;
      s.src = "/SyncPlayVocal/web/livekit-client.umd.js?v=3";
      s.async = true;
      s.onload = () => resolve(true);
      s.onerror = () => resolve(false);
      document.head.appendChild(s);
    });

    return await window.__SPV_LK_LOADING__;
  } catch {
    return false;
  }
}

/* ============================================================
   SyncPlayVocal - overlay.js (v13)
   - FIX: menu moderation always uses connId (with safe fallback userId->connId)
   - FIX: removes duplicate KickUser call
   - forced-mute badge uses connId (server sends targetConnId)
   - optional: listens to ForceMute (server->target) to toggle local mic
   - join/leave subtle chime (WebAudio)
   - DOES NOT add mobile compact rules (as requested)
   ============================================================ */

(() => {
  if (window.__SPV_OVERLAY_V13__) return;
  window.__SPV_OVERLAY_V13__ = true;

  const LOG_PREFIX = "[SPV overlay v13]";
  const qs = new URLSearchParams(location.search);

  const groupId = (qs.get("groupId") || "").trim();
  const groupName = (window.__SPV__?.roomLabel || qs.get("groupName") || "").trim();
  const roomFromContext = (window.__SPV__?.roomId || "").trim();
  const roomFallback = (qs.get("room") || "test").trim() || "test";
  const roomName = groupId || roomFromContext || roomFallback;
  const roomDisplay = roomName.length > 8 ? roomName.substring(0,8) : roomName;

  const jfToken = (window.__SPV__?.jfToken || "").trim();

  let lkRoom = null;
  let lkConnected = false;
  const remoteAudioEls = new Map(); // participantSid -> HTMLAudioElement[]

  let meName = "Moi";
  let meUserId = null;
  let micEnabled = true;

  const volumeMap = new Map();
  const muteMap = new Map();

  let hub = null;
  let hubConnected = false;
  let myConnId = null;
  let ownerConnId = null;
  const userMetaByUserId = new Map();
  const userMetaByConnId = new Map();

  let idleTimer = null;
  let isIdle = false;
  const IDLE_MS = 5000;
  const IDLE_MAX_USERS = 3;

  const HIDE_KEY = "spv_overlay_hidden_v1";
  let overlayHidden = false;

  // ✅ forced mute state (authoritative key = connId)
  const forcedMuteByConnId = new Map(); // connId => boolean
  const kickedRooms = new Set();

  // ✅ join/leave chime
  let audioUnlocked = false;
  let audioCtx = null;

  // Expose a minimal stable debug/runtime handle without changing behavior
  window.__SPV_OVERLAY__ = window.__SPV_OVERLAY__ || {};

  function log(...a) { console.log(LOG_PREFIX, ...a); }
  function warn(...a) { console.warn(LOG_PREFIX, ...a); }
  function err(...a) { console.error(LOG_PREFIX, ...a); }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
  }

  function guessOwnerFromGroupName(name) {
    const n = String(name || "").trim();
    const m = n.match(/^\s*Groupe\s+de\s+(.+)\s*$/i);
    if (m && m[1]) return m[1].trim();
    return "";
  }

  // Fix: no page scrollbar in iframe
  (function injectGlobalFixStyles() {
    const st = document.createElement("style");
    st.textContent = `
      html, body {
        margin: 0 !important;
        padding: 0 !important;
        overflow: hidden !important;
        background: transparent !important;
      }
      * { outline: none; }
    `;
    document.head.appendChild(st);
  })();

  // ---------------------------
  // UI root
  // ---------------------------
  const root = document.createElement("div");
  root.id = "spv-root";

  Object.assign(root.style, {
    position: "fixed",
    right: "16px",
    bottom: "22px",
    zIndex: "2147483647",
    pointerEvents: "auto",
  });

  root.innerHTML = `
    <div class="spv-floating">
      <button id="spv-toggle" class="spv-toggle" type="button" title="Masquer / Afficher">👁️</button>
    </div>

    <div class="spv-card" id="spv-card">
      <div class="spv-top">
        <div class="spv-toptext">
          <div class="spv-title" id="spv-title">SyncPlay Vocal</div>
          <div class="spv-sub">
            <span class="spv-me" id="spv-me-name">…</span>
            <span class="spv-dotsep">•</span>
            Room: <span id="spv-room">${escapeHtml(roomDisplay)}</span>
          </div>
        </div>

        <div class="spv-topBtns">
          <button id="spv-mic" class="spv-mic" type="button" title="Mute / Unmute" disabled>🎤</button>
        </div>
      </div>

      <div class="spv-actions" id="spv-actions">
        <button id="spv-join" type="button">Rejoindre</button>
        <button id="spv-leave" type="button" disabled>Quitter</button>
      </div>

      <div class="spv-status" id="spv-status">Prêt</div>

      <div class="spv-users">
        <div class="spv-users-title">Participants</div>
        <div class="spv-users-list" id="spv-users"></div>
      </div>

      <div class="spv-foot" id="spv-foot"></div>
    </div>
  `;

  const style = document.createElement("style");
  style.textContent = `
    .spv-floating{
      position:absolute;
      right:0;
      top:-40px;
      display:flex;
      gap:8px;
      justify-content:flex-end;
      align-items:center;
      pointer-events:auto;
    }

    .spv-toggle{
      width:28px;height:28px;border-radius:10px;
      border:0; cursor:pointer;
      background:rgba(20,20,20,0.75);
      color:#fff; font-size:14px; line-height:1;
      display:grid;place-items:center;
      box-shadow:0 10px 30px rgba(0,0,0,0.25);
      backdrop-filter: blur(6px);
      -webkit-backdrop-filter: blur(6px);
    }

    .spv-card{
      width: 320px;
      max-height: calc(100vh - 24px);
      background: rgba(20,20,20,0.85);
      color: #fff;
      border-radius: 16px;
      box-shadow: none !important;
      padding: 12px;
      font-family: system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif;
      backdrop-filter: blur(6px);
      -webkit-backdrop-filter: blur(6px);
      user-select: none;
      transition: opacity .18s ease, transform .18s ease;
      overflow: hidden;
    }

    .spv-top{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px}
    .spv-title{font-weight:900;font-size:14px;letter-spacing:.2px}
    .spv-sub{opacity:.8;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .spv-me{font-weight:900}
    .spv-dotsep{opacity:.55;margin:0 6px}
    .spv-topBtns{display:flex;gap:8px;align-items:center}

    .spv-mic{
      border:0;border-radius:12px;
      background:rgba(255,255,255,0.10);
      color:#fff;
      padding:8px 10px;
      cursor:pointer;
      font-size:14px;line-height:1;
    }
    .spv-mic.muted{background:rgba(255,80,80,0.18)}
    .spv-mic:disabled{opacity:.55;cursor:not-allowed}

    .spv-actions{display:flex;gap:10px}
    .spv-actions button{
      flex:1;border:0;border-radius:10px;padding:10px 12px;font-weight:900;cursor:pointer;
    }
    #spv-join{background:#2ecc71;color:#06150d}
    #spv-leave{background:rgba(255,255,255,0.12);color:#fff}
    #spv-leave:disabled,#spv-join:disabled{opacity:.55;cursor:not-allowed}

    .spv-status{margin-top:10px;font-size:12px;opacity:.85;white-space:pre-wrap;word-break:break-word}

    .spv-users{margin-top:10px}
    .spv-users-title{font-size:11px;opacity:.75;margin-bottom:6px}

    .spv-users-list{
      display:flex;flex-direction:column;gap:8px;
      max-height: 210px;
      overflow: auto;
      padding-right: 2px;
      overscroll-behavior: contain;
    }

    .spv-user{
      display:flex;align-items:center;justify-content:space-between;gap:10px;
      padding:8px;border-radius:12px;background:rgba(255,255,255,0.08)
    }
    .spv-user-left{display:flex;align-items:center;gap:10px;min-width:0}

    .spv-avaWrap{position:relative;width:34px;height:34px;flex:0 0 auto}
    .spv-ava{
      width:34px;height:34px;border-radius:999px;
      background:rgba(255,255,255,0.12);
      overflow:hidden;
      box-shadow:0 0 0 0 rgba(46,204,113,0);
      transition: box-shadow .18s ease;
    }
    .spv-ava img{width:100%;height:100%;object-fit:cover;display:block}
    .spv-ava.speaking{
      box-shadow: 0 0 0 3px rgba(46,204,113,0.85), 0 0 18px rgba(46,204,113,0.55);
    }

    .spv-name{
      font-size:12px;font-weight:900;
      overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
      max-width:160px;
      display:flex;align-items:center;gap:6px;
    }
    .spv-badges{opacity:.9;font-size:12px;display:inline-flex;gap:4px;align-items:center}

    .spv-badgeForced{
      font-size:11px;
      padding:2px 6px;
      border-radius:999px;
      background:rgba(255,80,80,0.18);
      border:1px solid rgba(255,255,255,0.10);
      opacity:.95;
      line-height:1;
      display:inline-flex;
      align-items:center;
      gap:6px;
    }

    .spv-controls{display:flex;align-items:center;gap:8px;flex:0 0 auto}
    .spv-btn{
      border:0;border-radius:10px;
      background:rgba(255,255,255,0.10);
      color:#fff;padding:6px 8px;cursor:pointer;font-size:12px;
    }
    .spv-btn.muted{background:rgba(255,80,80,0.18)}
    .spv-slider{width:86px}
    .spv-foot{margin-top:8px;font-size:11px;opacity:.6}

    .spv-dots{
      width:28px;height:28px;border-radius:10px;
      border:0; cursor:pointer;
      background:rgba(255,255,255,0.10);
      color:#fff; font-size:16px; line-height:1;
      display:grid;place-items:center;
    }
    .spv-dots:disabled{opacity:.45;cursor:not-allowed}

    .spv-menuWrap{position:relative}
    .spv-menu{
      position:absolute;
      right:0; top:32px;
      min-width: 190px;
      max-height: 220px;
      overflow: auto;
      overscroll-behavior: contain;
      background: rgba(24,24,24,0.96);
      border: 1px solid rgba(255,255,255,0.10);
      border-radius: 12px;
      box-shadow: 0 14px 40px rgba(0,0,0,0.55);
      padding: 6px;
      z-index: 2147483647;
    }
    .spv-menuItem{
      width:100%;
      text-align:left;
      border:0;
      border-radius:10px;
      padding:8px 10px;
      background:transparent;
      color:#fff;
      cursor:pointer;
      font-weight:700;
      font-size:12px;
      display:flex;align-items:center;gap:10px;
    }
    .spv-menuItem:hover{background:rgba(255,255,255,0.08)}
    .spv-menuItem.danger{background:rgba(255,80,80,0.16)}
    .spv-menuItem.danger:hover{background:rgba(255,80,80,0.22)}
    .spv-menuSep{height:1px;background:rgba(255,255,255,0.08);margin:6px 4px}

    #spv-root.spv-idle .spv-card{
      opacity: .22 !important;
      background: rgba(0,0,0,0.15) !important;
      backdrop-filter: blur(2px) !important;
      box-shadow: none !important;
      transform: translateY(2px);
    }
    #spv-root.spv-idle .spv-actions,
    #spv-root.spv-idle .spv-status,
    #spv-root.spv-idle .spv-users-title,
    #spv-root.spv-idle .spv-foot,
    #spv-root.spv-idle .spv-controls,
    #spv-root.spv-idle .spv-sub{
      display:none !important;
    }
    #spv-root.spv-idle .spv-users-list{
      max-height: none !important;
      overflow: hidden !important;
      padding-right:0 !important;
    }
    #spv-root.spv-idle .spv-top{margin-bottom:6px}
    #spv-root.spv-idle .spv-title{font-size:12px;opacity:.7}
    #spv-root.spv-idle .spv-user{padding:6px !important;background:transparent !important}
    #spv-root.spv-idle .spv-name{font-size:12px !important;opacity:.78;max-width:150px}
    #spv-root.spv-idle .spv-avaWrap{width:30px;height:30px}
    #spv-root.spv-idle .spv-ava{width:30px;height:30px}

    #spv-root.spv-hidden .spv-card{ display:none !important; }
    #spv-root.spv-hidden .spv-floating{ top: 0px !important; }
  `;
  document.head.appendChild(style);
  document.body.appendChild(root);

  document.documentElement.style.background = "transparent";
  document.body.style.background = "transparent";
  document.body.style.margin = "0";
  document.body.style.overflow = "visible";

  root.style.padding = "12px";
  root.style.boxSizing = "border-box";

  const $toggle = document.getElementById("spv-toggle");
  const $join = document.getElementById("spv-join");
  const $leave = document.getElementById("spv-leave");
  const $status = document.getElementById("spv-status");
  const $users = document.getElementById("spv-users");
  const $foot = document.getElementById("spv-foot");
  const $meName = document.getElementById("spv-me-name");
  const $title = document.getElementById("spv-title");
  const $mic = document.getElementById("spv-mic");

  function setStatus(msg) { $status.textContent = String(msg ?? ""); }
  function setFoot(msg) { $foot.textContent = String(msg ?? ""); }

  function setHidden(on) {
    overlayHidden = !!on;
    root.classList.toggle("spv-hidden", overlayHidden);
    $toggle.textContent = overlayHidden ? "🙈" : "👁️";
    $toggle.title = overlayHidden ? "Afficher l’overlay" : "Masquer l’overlay";
    try { localStorage.setItem(HIDE_KEY, overlayHidden ? "1" : "0"); } catch {}
  }

  try { setHidden(localStorage.getItem(HIDE_KEY) === "1"); } catch { setHidden(false); }

  $toggle.addEventListener("click", (ev) => {
    ev.stopPropagation();
    bumpIdleTimer();
    unlockAudio();
    setHidden(!overlayHidden);
  });

  function getLiveKit() { return window.LivekitClient || null; }

  // ---------------------------
  // WebAudio chime
  // ---------------------------
  function unlockAudio() {
    try {
      if (audioUnlocked) return;
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      audioCtx = audioCtx || new AC();

      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      g.gain.value = 0.0001;
      o.type = "sine";
      o.connect(g).connect(audioCtx.destination);
      o.start();
      o.stop(audioCtx.currentTime + 0.01);

      audioUnlocked = true;
    } catch {}
  }

  function playChime(type) {
    try {
      if (!audioUnlocked || !audioCtx) return;
      const now = audioCtx.currentTime;

      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = "sine";

      const f1 = type === "join" ? 880 : 660;
      const f2 = type === "join" ? 1100 : 520;

      o.frequency.setValueAtTime(f1, now);
      o.frequency.linearRampToValueAtTime(f2, now + 0.06);

      g.gain.setValueAtTime(0.0, now);
      g.gain.linearRampToValueAtTime(0.055, now + 0.01);
      g.gain.linearRampToValueAtTime(0.0, now + 0.12);

      o.connect(g).connect(audioCtx.destination);
      o.start(now);
      o.stop(now + 0.14);
    } catch {}
  }

  // ---------------------------
  // Idle logic
  // ---------------------------
  function setIdle(on) {
    if (isIdle === on) return;
    isIdle = on;
    root.classList.toggle("spv-idle", isIdle);
    renderParticipants();
  }

  function bumpIdleTimer() {
    setIdle(false);
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => setIdle(true), IDLE_MS);
  }

  ["mousemove","mousedown","touchstart","touchmove","keydown","wheel","pointerdown"].forEach(evt => {
    window.addEventListener(evt, () => { bumpIdleTimer(); unlockAudio(); }, { passive: true });
  });
  bumpIdleTimer();

  // ---------------------------
  // Jellyfin Me
  // ---------------------------
  async function loadJellyfinMe() {
    if (!jfToken) {
      meName = "Invité";
      meUserId = null;
      $meName.textContent = meName;
      return;
    }

    try {
      const r = await fetch("/Users/Me", { headers: { "X-Emby-Token": jfToken } });
      if (!r.ok) throw new Error("Users/Me " + r.status);
      const j = await r.json();
      meName = String(j?.Name || j?.Username || "Moi");
      meUserId = j?.Id || j?.UserId || null;
      $meName.textContent = meName;
    } catch (e) {
      warn("loadJellyfinMe failed:", e);
      meName = "Moi";
      meUserId = null;
      $meName.textContent = meName;
    }
  }

  function jellyfinAvatarUrl(userId) {
    if (!userId) return "";
    const tokenQ = jfToken ? `&api_key=${encodeURIComponent(jfToken)}` : "";
    return `/Users/${encodeURIComponent(userId)}/Images/Primary?quality=90${tokenQ}`;
  }

  function resolveParticipantUserId(participantLike) {
    const rawIdentity = String(participantLike?.identity || "").trim();
    const rawConnId = String(participantLike?.connId || "").trim();

    if (rawIdentity) {
      const byUserId = userMetaByUserId.get(rawIdentity);
      if (byUserId?.userId) return String(byUserId.userId);

      const byConnId = userMetaByConnId.get(rawIdentity);
      if (byConnId?.userId) return String(byConnId.userId);
    }

    if (rawConnId) {
      const byConnId = userMetaByConnId.get(rawConnId);
      if (byConnId?.userId) return String(byConnId.userId);
    }

    return rawIdentity || rawConnId || "";
  }

  function findMetaForParticipant(participantLike) {
    const rawIdentity = String(participantLike?.identity || "").trim();
    const rawConnId = String(participantLike?.connId || "").trim();
    const rawName = String(
      participantLike?.username ||
      participantLike?.name ||
      participantLike?.displayName ||
      ""
    ).trim();

    if (rawConnId) {
      const byConnId = userMetaByConnId.get(rawConnId);
      if (byConnId) return byConnId;
    }

    if (rawIdentity) {
      const byUserId = userMetaByUserId.get(rawIdentity);
      if (byUserId) return byUserId;

      const byConnId = userMetaByConnId.get(rawIdentity);
      if (byConnId) return byConnId;

      for (const meta of userMetaByUserId.values()) {
        if (String(meta?.username || "").trim().toLowerCase() === rawIdentity.toLowerCase()) {
          return meta;
        }
      }
    }

    if (rawName) {
      for (const meta of userMetaByUserId.values()) {
        if (String(meta?.username || "").trim().toLowerCase() === rawName.toLowerCase()) {
          return meta;
        }
      }
    }

    return null;
  }

  function buildParticipantItems() {
    const items = [];
    if (!lkRoom) return items;

    const localMeta =
      (meUserId ? userMetaByUserId.get(String(meUserId)) : null) ||
      (myConnId ? userMetaByConnId.get(String(myConnId)) : null) ||
      null;

    items.push({
      kind: "local",
      sid: lkRoom.localParticipant?.sid || "local",
      identity: meUserId || lkRoom.localParticipant?.identity || null,
      connId: localMeta?.connId || myConnId || null,
      userId: localMeta?.userId || meUserId || null,
      username: localMeta?.username || meName || "Moi",
      name: meName || localMeta?.username || "Moi"
    });

    lkRoom.remoteParticipants?.forEach?.((p) => {
      const meta = findMetaForParticipant({
        identity: p.identity || null,
        name: p.name || p.identity || "Participant"
      });

      items.push({
        kind: "remote",
        sid: p.sid,
        identity: p.identity || null,
        connId: meta?.connId || null,
        userId: meta?.userId || null,
        username: meta?.username || null,
        name: meta?.username || p.name || p.identity || "Participant"
      });
    });

    return items;
  }

  // ---------------------------
  // SignalR loader/connect
  // ---------------------------
  function loadScriptOnce(src) {
    return new Promise((resolve, reject) => {
      if ([...document.scripts].some(s => (s.src || "").includes(src))) return resolve(true);
      const s = document.createElement("script");
      s.src = src;
      s.async = true;
      s.onload = () => resolve(true);
      s.onerror = () => reject(new Error("Failed to load " + src));
      document.head.appendChild(s);
    });
  }

  async function ensureSignalR() {
    if (window.signalR && window.signalR.HubConnectionBuilder) return true;
    try {
      await loadScriptOnce("/SyncPlayVocal/web/signalr.min.js?v=1");
      return !!(window.signalR && window.signalR.HubConnectionBuilder);
    } catch (e) {
      warn("SignalR load failed:", e);
      return false;
    }
  }

  function updateMetaFromSnapshot(snapshot) {
    userMetaByUserId.clear();
    userMetaByConnId.clear();

    ownerConnId = snapshot?.ownerConnId || snapshot?.OwnerConnId || ownerConnId || null;

    const users = snapshot?.users || snapshot?.Users || [];
    for (const u of users) {
      const connId = u?.connId || u?.ConnId;
      const userId = u?.userId || u?.UserId;
      const username = u?.username || u?.Username || "";
      const isAdmin = !!(u?.isJellyfinAdmin ?? u?.IsJellyfinAdmin);
      const isOwner = !!(u?.isOwner ?? u?.IsOwner);

      if (!connId || !userId) continue;

      const meta = { connId, userId, username, isAdmin, isOwner };
      userMetaByUserId.set(String(userId), meta);
      userMetaByConnId.set(String(connId), meta);

      if (meUserId && String(userId) === String(meUserId)) {
        myConnId = connId;
      }

      // If server snapshot includes isForceMuted (optional), we accept it
      if (u?.isForceMuted === true || u?.isForceMuted === false) {
        forcedMuteByConnId.set(String(connId), !!u.isForceMuted);
      }
    }
  }

  function myIsOwner() {
    if (!myConnId) return false;
    return ownerConnId === myConnId || (userMetaByConnId.get(String(myConnId))?.isOwner === true);
  }

  function myIsAdmin() {
    if (!meUserId) return false;
    return userMetaByUserId.get(String(meUserId))?.isAdmin === true;
  }

  async function connectHub() {
    if (!jfToken || !meUserId || hubConnected) return;

    const ok = await ensureSignalR();
    if (!ok) return;

    try {
      hub = new window.signalR.HubConnectionBuilder()
        .withUrl(`/syncplayvocalhub?access_token=${encodeURIComponent(jfToken)}`)
        .withAutomaticReconnect()
        .build();

      hub.on("RoomSnapshot", (snap) => {
        updateMetaFromSnapshot(snap);
        renderParticipants();
      });

      hub.on("OwnerChanged", (e) => {
        if (e?.roomId && String(e.roomId) !== String(roomName)) return;
        ownerConnId = e?.ownerConnId || ownerConnId;
        for (const m of userMetaByUserId.values()) {
          m.isOwner = (m.connId === ownerConnId);
        }
        renderParticipants();
      });

      // Broadcast: forced mute changed (connId keyed)
      hub.on("ForcedMuteChanged", (p) => {
        try {
          if (p?.roomId && String(p.roomId) !== String(roomName)) return;
          const tc = String(p?.targetConnId || "").trim();
          if (!tc) return;
          forcedMuteByConnId.set(tc, !!p?.muted);
          renderParticipants();
        } catch {}
      });

      // Direct-to-target: enforce local mic
      hub.on("ForceMute", async (p) => {
        try {
          if (p?.roomId && String(p.roomId) !== String(roomName)) return;
          const muted = !!p?.muted;

          if (myConnId) forcedMuteByConnId.set(String(myConnId), muted);

          if (lkRoom?.localParticipant) {
            micEnabled = !muted;
            await lkRoom.localParticipant.setMicrophoneEnabled(!muted);

            $mic.classList.toggle("muted", muted);
            $mic.textContent = muted ? "🔇" : "🎤";
            setStatus(muted ? "Micro coupé par l’owner/admin 🎙🚫" : "Micro rétabli ✅");
          } else {
            setStatus(muted ? "Micro doit être coupé 🎙🚫" : "Micro peut être rétabli ✅");
          }

          renderParticipants();
        } catch (e) {
          warn("ForceMute apply failed:", e);
        }
      });

      hub.on("Kicked", async (p) => {
        try {
          if (p?.roomId && String(p.roomId) !== String(roomName)) return;

          kickedRooms.add(String(roomName));

          if (myConnId) {
            forcedMuteByConnId.delete(String(myConnId));
            userMetaByConnId.delete(String(myConnId));
          }
          if (meUserId) {
            userMetaByUserId.delete(String(meUserId));
          }

          ownerConnId = null;
          setStatus("Vous avez été expulsé du vocal ⛔");
          setFoot("Kick reçu");

          await disconnectLiveKit();

          try { closeAllMenus(); } catch {}
          renderParticipants();
        } catch (e) {
          warn("Kicked apply failed:", e);
        }
      });

      hub.onclose(() => { hubConnected = false; });

      await hub.start();
      hubConnected = true;

      await hub.invoke("JoinRoom", roomName);
      setFoot("Hub OK");
      log("SignalR connected.");
    } catch (e) {
      warn("Hub connect failed:", e);
      hubConnected = false;
      hub = null;
    }
  }

  async function safeHubInvoke(method, ...args) {
    if (!hub || !hubConnected) throw new Error("Hub non connecté.");
    try {
      return await hub.invoke(method, ...args);
    } catch (e) {
      // keep original server message if possible
      throw new Error(e?.message || `Fonction non dispo côté serveur: ${method}`);
    }
  }

  // ---------------------------
  // LiveKit token endpoint
  // ---------------------------
  async function fetchLiveKitCredentials() {
    setStatus("Récupération du token…");
    setFoot("");

    if (!jfToken) {
      throw new Error("Token Jellyfin introuvable dans l’overlay. Connecte-toi à Jellyfin puis Ctrl+F5.");
    }

    const url = `/SyncPlayVocal/livekit/token?room=${encodeURIComponent(roomName)}`;
    const r = await fetch(url, { method: "GET", headers: { "X-Emby-Token": jfToken } });

    const txt = await r.text();
    if (!r.ok) throw new Error(`Token endpoint error: ${r.status}\n${txt}`);

    let j;
    try { j = JSON.parse(txt); } catch { throw new Error("Réponse token non-JSON:\n" + txt.slice(0, 300)); }

    const token = j?.token || j?.Token || "";
    const lkUrl = j?.url || j?.Url || "";
    if (!token || !lkUrl) throw new Error("Réponse token invalide.\n" + txt.slice(0, 300));

    return { token: String(token), url: String(lkUrl) };
  }

  function detachParticipantAudio(participantSid) {
    const arr = remoteAudioEls.get(String(participantSid)) || [];
    for (const el of arr) {
      try { el.pause(); } catch {}
      try { el.srcObject = null; } catch {}
      try { el.remove(); } catch {}
    }
    remoteAudioEls.delete(String(participantSid));
  }

  function attachRemoteAudioTrack(participantSid, track) {
    try {
      if (!participantSid || !track || typeof track.attach !== "function") return;

      const el = document.createElement("audio");
      el.autoplay = true;
      el.playsInline = true;
      el.style.display = "none";
      document.body.appendChild(el);

      track.attach(el);

      const key = String(participantSid);
      const arr = remoteAudioEls.get(key) || [];
      arr.push(el);
      remoteAudioEls.set(key, arr);

      setTimeout(() => applyRemoteAudioVolume(participantSid), 0);
    } catch (e) {
      warn("attachRemoteAudioTrack failed:", e);
    }
  }

  // ---------------------------
  // Volume helpers
  // ---------------------------
  function applyRemoteAudioVolume(participantSid) {
    if (!lkRoom || !participantSid) return;

    let participant = null;
    lkRoom.remoteParticipants?.forEach?.((p) => {
      if (participant) return;
      if (String(p?.sid || "") === String(participantSid)) {
        participant = p;
      }
    });
    if (!participant) return;

    const vol = volumeMap.has(participantSid) ? volumeMap.get(participantSid) : 1;
    const muted = muteMap.get(participantSid) === true;
    const finalVol = muted ? 0 : Math.max(0, Math.min(1, Number(vol)));

    participant.audioTrackPublications?.forEach?.((pub) => {
      const track = pub?.audioTrack;
      if (!track) return;

      const elements = Array.isArray(track?.attachedElements) ? track.attachedElements : [];
      for (const el of elements) {
        if (el && typeof el.volume === "number") {
          el.volume = finalVol;
        }
      }
    });
  }

  function applyAllRemoteVolumes() {
    if (!lkRoom) return;
    lkRoom.remoteParticipants?.forEach?.((p) => applyRemoteAudioVolume(p.sid));
  }


  async function ensureMicrophonePermission() {
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error("getUserMedia non supporté sur cet appareil.");
      }

      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });

      try {
        stream.getTracks().forEach(t => t.stop());
      } catch {}

      return true;
    } catch (e) {
      const name = String(e?.name || "");
      const msg = String(e?.message || e || "");

      if (name === "NotAllowedError" || /denied|permission/i.test(msg)) {
        throw new Error("Permission micro refusée. Vérifie les autorisations du navigateur/site.");
      }

      if (name === "NotFoundError" || /not found|no device/i.test(msg)) {
        throw new Error("Aucun micro détecté sur l’appareil.");
      }

      if (name === "NotReadableError" || /device in use|could not start/i.test(msg)) {
        throw new Error("Micro occupé ou inaccessible.");
      }

      throw new Error("Accès micro impossible : " + msg);
    }
  }

  // ---------------------------
  // LiveKit connect/disconnect
  // ---------------------------
  async function connectLiveKit() {
    if (kickedRooms.has(String(roomName))) {
      setStatus("Vous avez été expulsé du vocal ⛔");
      setFoot("Kick reçu");
      return;
    }

    const LK = getLiveKit();
    if (!LK) throw new Error("LivekitClient introuvable (SDK non chargé).");

    const creds = await fetchLiveKitCredentials();
    setStatus("Connexion LiveKit…");

    lkRoom = new LK.Room();
    window.__SPV_OVERLAY__.lkRoom = lkRoom;

    lkRoom
      .on(LK.RoomEvent.ParticipantConnected, () => {
        playChime("join");
        renderParticipants();
      })
      .on(LK.RoomEvent.ParticipantDisconnected, () => {
        playChime("leave");
        renderParticipants();
      })
      .on(LK.RoomEvent.ActiveSpeakersChanged, () => renderParticipants())
      .on(LK.RoomEvent.TrackSubscribed, (track, publication, participant) => {
        try {
          const kind = String(track?.kind || publication?.kind || "").toLowerCase();
          if (kind === "audio") {
            attachRemoteAudioTrack(participant?.sid, track);
          }
        } catch {}
        setTimeout(() => applyAllRemoteVolumes(), 0);
        renderParticipants();
      })
      .on(LK.RoomEvent.TrackUnsubscribed, (track, publication, participant) => {
        try {
          const kind = String(track?.kind || publication?.kind || "").toLowerCase();
          if (kind === "audio" && participant?.sid) {
            detachParticipantAudio(participant.sid);
          }
        } catch {}
        renderParticipants();
      })
      .on(LK.RoomEvent.Disconnected, () => {
        lkConnected = false;
        setStatus("Déconnecté.");
        $join.disabled = false;
        $leave.disabled = true;
        $mic.disabled = true;
        renderParticipants();
      });

    await lkRoom.connect(creds.url, creds.token);

    lkRoom.remoteParticipants?.forEach?.((p) => {
      p.audioTrackPublications?.forEach?.((pub) => {
        const track = pub?.audioTrack || pub?.track;
        if (track) attachRemoteAudioTrack(p.sid, track);
      });
    });

    // default mic ON (server may force-mute via ForceMute later)
    await lkRoom.localParticipant.setMicrophoneEnabled(true);
    micEnabled = true;

    lkConnected = true;
    setStatus("Connecté 🎤");
    setFoot("OK");

    $join.disabled = true;
    $leave.disabled = false;
    $mic.disabled = false;
    $mic.classList.toggle("muted", !micEnabled);
    $mic.textContent = micEnabled ? "🎤" : "🔇";

    try { await connectHub(); } catch {}

    renderParticipants();
  }

  async function disconnectLiveKit() {
    try { if (hub && hubConnected) { try { await hub.invoke("LeaveRoom", roomName); } catch {} } } catch {}

    try {
      if (lkRoom) {
        setStatus("Déconnexion…");
        lkRoom.remoteParticipants?.forEach?.((p) => detachParticipantAudio(p.sid));
        await lkRoom.disconnect();
      }
    } catch (e) {
      warn("disconnect error:", e);
    } finally {
      lkRoom = null;
      window.__SPV_OVERLAY__.lkRoom = null;
      lkConnected = false;
      micEnabled = true;

      setStatus("Prêt");
      setFoot("");

      $join.disabled = false;
      $leave.disabled = true;
      $mic.disabled = true;
      $mic.classList.remove("muted");
      $mic.textContent = "🎤";

      renderParticipants();
    }
  }

  // ---------------------------
  // Participants + menu
  // ---------------------------
  function isSpeakingSid(sid) {
    if (!lkRoom) return false;
    return lkRoom.activeSpeakers?.some(p => p?.sid === sid) || false;
  }

  function isForcedMutedByUserId(userId) {
    if (!userId) return false;
    const meta = userMetaByUserId.get(String(userId));
    const connId = meta?.connId;
    if (!connId) return false;
    return forcedMuteByConnId.get(String(connId)) === true;
  }

  function badgeTextForUserId(userId) {
    if (!userId) return "";
    const meta = userMetaByUserId.get(String(userId));
    if (!meta) return "";
    const parts = [];
    if (meta.isOwner) parts.push("👑");
    if (meta.isAdmin) parts.push("🛡️");
    return parts.join("");
  }

  function closeAllMenus() {
    document.querySelectorAll(".spv-menu").forEach(el => el.remove());
  }

  window.addEventListener("click", () => closeAllMenus(), { passive: true });

  function toggleMenu(anchorEl, items) {
    closeAllMenus();

    const wrap = document.createElement("div");
    wrap.className = "spv-menu";

    for (const it of items) {
      if (it.type === "sep") {
        const sep = document.createElement("div");
        sep.className = "spv-menuSep";
        wrap.appendChild(sep);
        continue;
      }
      const b = document.createElement("button");
      b.type = "button";
      b.className = "spv-menuItem" + (it.danger ? " danger" : "");
      b.textContent = it.label;
      b.onclick = async (ev) => {
        ev.stopPropagation();
        closeAllMenus();
        try {
          await it.onClick();
        } catch (e) {
          setStatus("Action échouée ❌\n" + (e?.message || String(e)));
        }
      };
      wrap.appendChild(b);
    }

    const parent = anchorEl.closest(".spv-menuWrap") || anchorEl.parentNode;
    parent.appendChild(wrap);
  }

  function canModerateTarget(targetUserId) {
    const target = userMetaByUserId.get(String(targetUserId));
    const targetIsAdmin = target?.isAdmin === true;

    if (myIsAdmin()) return true;
    if (myIsOwner() && !targetIsAdmin) return true;
    return false;
  }

  // ✅ FIXED: always resolves targetConnId safely
    // ✅ FIXED: allow moderation even if connId not ready (fallback to userId)
  function buildMenuForUser(target) {
    const items = [];
    const hasHub = !!(hub && hubConnected);

    const targetUserId = target?.userId || target?.identity || null;
    const targetIsMe = meUserId && targetUserId && String(targetUserId) === String(meUserId);

    // Prefer connId if available, else fallback to userId (Hub resolves it)
    const meta = target?.connId
      ? target
      : (targetUserId ? (userMetaByUserId.get(String(targetUserId)) || target) : target);

    const targetConnId = String(meta?.connId || "").trim();
    const hubTargetKey = targetConnId || (targetUserId ? String(targetUserId).trim() : "");

    // Permission check: if we don't have snapshot/meta yet, still allow admin/owner to try.
    // (Hub will refuse if target not actually in room.)
    const mayModerate =
      myIsAdmin() || myIsOwner() || (targetUserId ? canModerateTarget(targetUserId) : false);

    if (!targetIsMe && (myIsOwner() || myIsAdmin())) {
      items.push({
        label: "👑 Donner la propriété",
        onClick: async () => {
          if (!hasHub) throw new Error("Hub non connecté.");
          if (!hubTargetKey) throw new Error("Cible introuvable (id manquant).");
          await safeHubInvoke("TransferOwner", roomName, hubTargetKey);
          setStatus("Propriété transférée ✅");
        }
      });
    }

    if (!targetIsMe && mayModerate) {
      items.push({
        label: "🔇 Mute pour tout le monde",
        onClick: async () => {
          if (!hasHub) throw new Error("Hub non connecté.");
          if (!hubTargetKey) throw new Error("Cible introuvable (id manquant).");

          await safeHubInvoke("MuteForAll", roomName, hubTargetKey, true);

          // If we know connId, update local UI immediately; otherwise wait for ForcedMuteChanged
          if (targetConnId) forcedMuteByConnId.set(targetConnId, true);

          setStatus("Mute global demandé ✅");
          renderParticipants();
        }
      });

      items.push({
        label: "🔊 Unmute pour tout le monde",
        onClick: async () => {
          if (!hasHub) throw new Error("Hub non connecté.");
          if (!hubTargetKey) throw new Error("Cible introuvable (id manquant).");

          await safeHubInvoke("MuteForAll", roomName, hubTargetKey, false);

          if (targetConnId) forcedMuteByConnId.set(targetConnId, false);

          setStatus("Unmute global demandé ✅");
          renderParticipants();
        }
      });
    }

    if (!targetIsMe && mayModerate) {
      items.push({ type: "sep" });
      items.push({
        label: "⛔ Kick",
        danger: true,
        onClick: async () => {
          if (!hasHub) throw new Error("Hub non connecté.");
          if (!hubTargetKey) throw new Error("Cible introuvable (id manquant).");

          await safeHubInvoke("KickUser", roomName, hubTargetKey);

          if (targetConnId) forcedMuteByConnId.delete(targetConnId);

          setStatus("Kick demandé ✅");
          renderParticipants();
        }
      });
    }

    if (!items.length) {
      items.push({ label: "Aucune action", onClick: async () => {} });
    }

    return items;
  }

  function renderParticipants() {
    $users.innerHTML = "";

    const items = buildParticipantItems();

    if (!items.length) {
      const empty = document.createElement("div");
      empty.style.opacity = "0.75";
      empty.style.fontSize = "12px";
      empty.textContent = lkConnected ? "Aucun participant." : "Non connecté.";
      $users.appendChild(empty);
      return;
    }

    const renderList = isIdle ? items.slice(0, IDLE_MAX_USERS) : items;

    for (const it of renderList) {
      const row = document.createElement("div");
      row.className = "spv-user";

      const left = document.createElement("div");
      left.className = "spv-user-left";

      const avaWrap = document.createElement("div");
      avaWrap.className = "spv-avaWrap";

      const ava = document.createElement("div");
      ava.className = "spv-ava" + (isSpeakingSid(it.sid) ? " speaking" : "");

      const resolvedUserId = String(it.userId || resolveParticipantUserId(it) || "").trim();
      const imgUrl = jellyfinAvatarUrl(resolvedUserId);
      if (imgUrl) {
        const img = document.createElement("img");
        img.alt = "Avatar";
        img.src = imgUrl;
        img.onerror = () => {};
        ava.appendChild(img);
      }

      avaWrap.appendChild(ava);

      const name = document.createElement("div");
      name.className = "spv-name";

      const displayName = it.kind === "local" ? (meName || "Moi") : (it.username || it.name);
      const badge = badgeTextForUserId(resolvedUserId);
      const forced = isForcedMutedByUserId(resolvedUserId);

      const nameText = document.createElement("span");
      nameText.textContent = displayName;
      name.appendChild(nameText);

      if (badge) {
        const b = document.createElement("span");
        b.className = "spv-badges";
        b.textContent = badge;
        name.appendChild(b);
      }

      if (forced) {
        const fm = document.createElement("span");
        fm.className = "spv-badgeForced";
        fm.title = "Micro coupé par l'owner/admin";
        fm.textContent = "🔇 forcé";
        name.appendChild(fm);
      }

      left.appendChild(avaWrap);
      left.appendChild(name);

      const controls = document.createElement("div");
      controls.className = "spv-controls";

      if (it.kind === "remote") {
        const muted = muteMap.get(it.sid) === true;

        const btn = document.createElement("button");
        btn.className = "spv-btn" + (muted ? " muted" : "");
        btn.textContent = muted ? "🔇" : "🔊";
        btn.title = muted ? "Rétablir le son (local)" : "Couper le son (local)";
        btn.onclick = (ev) => {
          ev.stopPropagation();
          bumpIdleTimer();
          unlockAudio();
          muteMap.set(it.sid, !muted);
          applyRemoteAudioVolume(it.sid);
          renderParticipants();
        };

        const vol = volumeMap.has(it.sid) ? volumeMap.get(it.sid) : 1;
        const slider = document.createElement("input");
        slider.className = "spv-slider";
        slider.type = "range";
        slider.min = "0";
        slider.max = "1";
        slider.step = "0.05";
        slider.value = String(vol);
        slider.title = "Volume (local)";
        slider.oninput = (ev) => {
          ev.stopPropagation();
          bumpIdleTimer();
          unlockAudio();
          volumeMap.set(it.sid, Number(slider.value));
          applyRemoteAudioVolume(it.sid);
        };

        const menuWrap = document.createElement("div");
        menuWrap.className = "spv-menuWrap";
        menuWrap.onclick = (ev) => ev.stopPropagation();

        const dots = document.createElement("button");
        dots.type = "button";
        dots.className = "spv-dots";
        dots.textContent = "⋯";
        dots.title = "Actions";
        dots.disabled = false;

        dots.onclick = (ev) => {
          ev.stopPropagation();
          bumpIdleTimer();
          unlockAudio();

          const targetUserId = resolvedUserId || it.userId || it.identity;
          const targetMeta =
            (targetUserId ? userMetaByUserId.get(String(targetUserId)) : null) ||
            (it.connId ? userMetaByConnId.get(String(it.connId)) : null) ||
            {
              userId: targetUserId || null,
              username: it.username || it.name,
              connId: it.connId || null,
              isOwner: false,
              isAdmin: false
            };

          const menuItems = buildMenuForUser(targetMeta);
          toggleMenu(dots, menuItems);
        };

        menuWrap.appendChild(dots);

        controls.appendChild(btn);
        controls.appendChild(slider);
        controls.appendChild(menuWrap);
      }

      row.appendChild(left);
      row.appendChild(controls);
      $users.appendChild(row);
    }

    setTimeout(() => applyAllRemoteVolumes(), 0);
  }

  // ---------------------------
  // Buttons
  // ---------------------------
  $join.addEventListener("click", async () => {
    bumpIdleTimer();
    unlockAudio();
    $join.disabled = true;
    try {
      setStatus("Demande d’accès au micro…");
      await ensureMicrophonePermission();
      await connectLiveKit();
    } catch (e) {
      err("Join failed:", e);
      setStatus("Join fail ❌\n" + (e?.message || String(e)));
      $join.disabled = false;
      $leave.disabled = true;
      $mic.disabled = true;
    }
  });

  $leave.addEventListener("click", async () => {
    bumpIdleTimer();
    unlockAudio();
    $leave.disabled = true;
    await disconnectLiveKit();
  });

  $mic.addEventListener("click", async () => {
    bumpIdleTimer();
    unlockAudio();
    if (!lkRoom) return;

    // Optional: if I'm forced-muted, block user toggling ON
    if (myConnId && forcedMuteByConnId.get(String(myConnId)) === true) {
      setStatus("Micro forcé en mute par l’owner/admin 🎙🚫");
      return;
    }

    try {
      micEnabled = !micEnabled;
      await lkRoom.localParticipant.setMicrophoneEnabled(micEnabled);
      $mic.classList.toggle("muted", !micEnabled);
      $mic.textContent = micEnabled ? "🎤" : "🔇";
    } catch (e) {
      warn("mic toggle failed:", e);
    }
  });

  // Init
  setStatus("Prêt");
  renderParticipants();
  loadJellyfinMe().then(() => {
    const owner = guessOwnerFromGroupName(groupName);
    if (owner) $title.textContent = `Salon de ${owner}`;
    else $title.textContent = "SyncPlay Vocal";
  });

  log("roomName =", roomName);
  log("jfToken present? =", !!jfToken);
  log("LivekitClient present? =", !!window.LivekitClient);
})();
