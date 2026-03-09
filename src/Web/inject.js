(() => {
  if (window.__SPV_INJECTED__) return;
  window.__SPV_INJECTED__ = true;

  const DEBUG = (() => {
    try { return localStorage.getItem("spvDebug") === "1"; } catch { return false; }
  })();

  const log = (...a) => DEBUG && console.log("[SPV inject]", ...a);
  const warn = (...a) => console.warn("[SPV inject]", ...a);

  function loadCssOnce(href, id) {
    if (id && document.getElementById(id)) return;
    const l = document.createElement("link");
    l.rel = "stylesheet";
    l.href = href;
    if (id) l.id = id;
    document.head.appendChild(l);
  }

  function loadScriptOnce(src, id) {
    return new Promise((resolve, reject) => {
      if (id && document.getElementById(id)) return resolve();
      const s = document.createElement("script");
      s.src = src;
      if (id) s.id = id;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error("failed to load " + src));
      document.head.appendChild(s);
    });
  }

  let overlayLoaded = false;
  let currentRoom = null;
  let currentRoomLabel = null;
  let startedRooms = {};

  function getApiClient() {
    return window.ApiClient || window.apiClient || null;
  }

  function getTokenFromApiClient(ac) {
    try {
      if (!ac) return null;
      if (typeof ac.accessToken === "function") return ac.accessToken();
      if (typeof ac.getAccessToken === "function") return ac.getAccessToken();
      if (typeof ac._accessToken === "string") return ac._accessToken;
    } catch {}
    return null;
  }

  let _meUserId = null;

  function getMeUserIdFast(ac) {
    try {
      if (!ac) return null;
      if (typeof ac.getCurrentUserId === "function") {
        const v = ac.getCurrentUserId();
        if (v) return (v + "").trim();
      }
      if (typeof ac.currentUserId === "function") {
        const v = ac.currentUserId();
        if (v) return (v + "").trim();
      }
      const candidates = [ac._currentUserId, ac.currentUserId, ac._userId, ac.userId];
      for (const c of candidates) {
        if (typeof c === "string" && c.trim()) return c.trim();
      }
    } catch {}
    return null;
  }

  async function getMeUserId(ac) {
    if (_meUserId) return _meUserId;
    if (!ac || !ac.getUrl || !ac.getJSON) return null;

    const fast = getMeUserIdFast(ac);
    if (fast) {
      _meUserId = fast;
      return _meUserId;
    }

    try {
      const me = await ac.getJSON(ac.getUrl("Users/Me"));
      const id = (me?.Id || me?.id || "").toString().trim();
      if (id) _meUserId = id;
      return _meUserId;
    } catch {
      return null;
    }
  }

  function normalizeGroups(data) {
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.Groups)) return data.Groups;
    if (Array.isArray(data?.groups)) return data.groups;
    return null;
  }

  function getGroupId(g) {
    return (g?.GroupId || g?.Id || g?.groupId || g?.id || "").toString().trim();
  }

  function getGroupName(g) {
    return (g?.GroupName || g?.Name || g?.groupName || g?.name || "").toString().trim();
  }

  function getParticipants(g) {
    const p = g?.Participants || g?.participants || g?.Users || g?.users || null;
    return Array.isArray(p) ? p : null;
  }

  function getParticipantUserId(p) {
    return (p?.UserId || p?.userId || p?.User?.Id || p?.user?.id || p?.Id || p?.id || "").toString().trim();
  }

  async function tryGetSyncPlayRoomInfo() {
    const ac = getApiClient();
    if (!ac || !ac.getUrl || !ac.getJSON) return null;

    let groupsRaw;
    try {
      groupsRaw = await ac.getJSON(ac.getUrl("SyncPlay/List"));
    } catch (e) {
      log("SyncPlay/List failed", e);
      return null;
    }

    const groups = normalizeGroups(groupsRaw);
    if (!groups || !groups.length) return null;

    if (groups.length === 1) {
      const g0 = groups[0];
      return {
        id: getGroupId(g0) || getGroupName(g0) || "syncplay",
        label: getGroupName(g0) || null,
      };
    }

    const meId = await getMeUserId(ac);
    if (meId) {
      const meLower = meId.toLowerCase();
      const mine = groups.find(g => {
        const participants = getParticipants(g);
        if (!participants) return false;
        return participants.some(p => {
          const uid = getParticipantUserId(p);
          return uid && uid.toLowerCase() === meLower;
        });
      });

      if (mine) {
        return {
          id: getGroupId(mine) || getGroupName(mine) || "syncplay",
          label: getGroupName(mine) || null,
        };
      }
    }

    const best = groups[0];
    return {
      id: getGroupId(best) || getGroupName(best) || "syncplay",
      label: getGroupName(best) || null,
    };
  }

  function isPlaybackLaunched() {
    try {
      const v = document.querySelector("video");
      const a = document.querySelector("audio");
      const m = v || a;
      if (!m) return false;
      return !!(
        (m.currentSrc && m.currentSrc.length > 0) ||
        (m.src && m.src.length > 0) ||
        m.readyState > 0
      );
    } catch {
      return false;
    }
  }

  function markRoomStarted(roomId) {
    if (!roomId) return;
    startedRooms[roomId] = true;
  }

  function isRoomStarted(roomId) {
    return !!startedRooms[roomId];
  }

  async function ensureOverlayLoaded(roomId, roomLabel) {
    if (overlayLoaded) return;

    const ac = getApiClient();
    const token = getTokenFromApiClient(ac);

    window.__SPV__ = window.__SPV__ || {};
    window.__SPV__.roomId = roomId;
    window.__SPV__.roomLabel = roomLabel || null;
    if (token) window.__SPV__.jfToken = token;

    loadCssOnce("/SyncPlayVocal/web/overlay.css?v=3", "spv-overlay-css");

    try {
      await loadScriptOnce("/SyncPlayVocal/web/livekit-client.umd.js?v=3", "spv-livekit-js");
      await loadScriptOnce("/SyncPlayVocal/web/overlay.js?v=5", "spv-overlay-js");
      overlayLoaded = true;
      log("overlay loaded");
    } catch (e) {
      warn("overlay load failed", e);
    }
  }

  function removeOverlay(reason) {
    try { log("removeOverlay:", reason); } catch {}

    const wrap = document.getElementById("spv-root");
    if (wrap) wrap.remove();

    try {
      if (window.__SPV_OVERLAY__ && typeof window.__SPV_OVERLAY__.disconnect === "function") {
        window.__SPV_OVERLAY__.disconnect(reason || "inject_remove");
      } else if (window.__SPV_OVERLAY__ && typeof window.__SPV_OVERLAY__.leave === "function") {
        window.__SPV_OVERLAY__.leave(reason || "inject_remove");
      }
    } catch {}

    try {
      window.postMessage({ type: "SPV_DISCONNECT", reason: reason || "inject_remove" }, "*");
    } catch {}

    overlayLoaded = false;
  }

  async function tick() {
    try {
      const info = await tryGetSyncPlayRoomInfo();

      if (!info || !info.id) {
        currentRoom = null;
        currentRoomLabel = null;
        startedRooms = {};
        removeOverlay("not_in_syncplay");
        return;
      }

      const roomId = info.id;
      const roomLabel = info.label || null;

      if (currentRoom && currentRoom !== roomId) {
        startedRooms = {};
        removeOverlay("room_changed");
      }

      currentRoom = roomId;
      currentRoomLabel = roomLabel;

      if (!isPlaybackLaunched()) {
        removeOverlay("no_media_loaded");
        return;
      }

      markRoomStarted(roomId);

      if (!isRoomStarted(roomId)) return;

      await ensureOverlayLoaded(roomId, roomLabel);

      const wrap = document.getElementById("spv-root");
      if (wrap) wrap.classList.remove("spv-idle");
    } catch (e) {
      log("tick error", e);
    }
  }

  tick();
  setInterval(tick, 3000);
})();