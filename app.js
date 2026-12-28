(() => {
  "use strict";

  // ================= STATE & STORAGE KEYS =================
  const STORAGE_KEYS = {
    PROFILE: "codechat_profile_v1",
    ROOMS: "codechat_rooms_v1",
    SB_OVERRIDE: "codechat_sb_override_v1",
    CACHE_PREFIX: "codechat_msgs_",
    SEEN_STATUSES: "codechat_seen_statuses_v1"
  };

  let sb = null;
  let swReg = null;
  let profile = loadProfile();
  let rooms = loadRooms();
  let activeRoom = null;
  let activeTab = "chats";

  let messageMap = new Map();       // msgId -> msg object
  let renderedMsgIds = new Set();
  let processedMsgIds = new Set();
  let roomChannels = new Map();     // roomCode -> Supabase Realtime channel
  let onlinePeersByRoom = new Map();// roomCode -> Array<{user_id, name}>
  let statusChannel = null;

  // Status state
  let allStatuses = [];
  let seenStatusIds = loadSeenStatusIds();
  let composerStatusType = "text";
  let composerBgColor = "#075e54";
  let composerStatusFile = null;
  let viewerStatuses = [];
  let viewerIndex = 0;
  let viewerTimer = null;

  // Voice recording state
  let mediaRecorder = null;
  let audioChunks = [];
  let recTimerId = null;
  let recSeconds = 0;
  let recCancelled = false;

  // WebRTC call state
  let pc = null;
  let localStream = null;
  let currentCall = null;
  let pendingIncoming = null;
  let iceQueue = [];
  let micMuted = false;
  let camOff = false;
  let facingMode = "user";
  let ringInterval = null;
  let callTimeoutId = null;

  const ICE_SERVERS = {
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" },
      { urls: "stun:stun.cloudflare.com:3478" }
    ]
  };

  // ================= DOM ELEMENTS =================
  const $ = (id) => document.getElementById(id);

  const viewChat = $("view-chat");
  const connPill = $("connection-pill");
  const setupBanner = $("setup-banner");
  const setupBannerTitle = $("setup-banner-title");
  const setupBannerDesc = $("setup-banner-desc");
  const notifBanner = $("notif-banner");
  const notifIcon = $("notif-icon");
  const roomListEl = $("room-list");
  const emptyRoomsEl = $("empty-rooms");

  // Chat screen
  const chatAvatar = $("chat-avatar");
  const chatActiveDot = $("chat-active-dot");
  const chatTitle = $("chat-title");
  const chatCodeSub = $("chat-code-sub");
  const messagesEl = $("messages-container");
  const msgInput = $("msg-input");
  const photoInput = $("photo-input");
  const btnSendOrMic = $("btn-send-or-mic");
  const iconMic = $("icon-mic");
  const iconSend = $("icon-send");
  const composerBar = $("composer-bar");
  const recordingBar = $("recording-bar");
  const recTimerEl = $("rec-timer");

  // Modals & Overlays
  const modalAddRoom = $("modal-add-room");
  const modalRoomInfo = $("modal-room-info");
  const modalMsgInfo = $("modal-msg-info");
  const modalAddStatus = $("modal-add-status");
  const modalSettings = $("modal-settings");
  const statusViewer = $("status-viewer");

  const incomingOverlay = $("incoming-call-overlay");
  const callOverlay = $("call-overlay");
  const remoteVideo = $("remote-video");
  const localVideo = $("local-video");
  const callAudioBg = $("call-audio-placeholder");

  // ================= INITIALIZATION =================
  init();

  async function init() {
    bindEvents();
    renderRoomList();
    updateMyStatusAvatar();
    await registerServiceWorker();
    updateNotificationUI();

    if (!profile.name) {
      openSettingsModal(true);
    }
    await initSupabase();

    // Handle deep-link from tapped top-bar notification (?room=CODE)
    const params = new URLSearchParams(window.location.search);
    const deepRoom = params.get("room");
    if (deepRoom) {
      const code = normalizeCode(deepRoom);
      if (rooms.some((r) => r.code === code)) {
        openRoom(code);
      }
    }
  }

  async function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) return;
    try {
      swReg = await navigator.serviceWorker.register("./sw.js");
      navigator.serviceWorker.addEventListener("message", (event) => {
        if (event.data && event.data.type === "OPEN_ROOM" && event.data.roomCode) {
          const code = normalizeCode(event.data.roomCode);
          if (rooms.some((r) => r.code === code)) {
            openRoom(code);
          }
        }
      });
    } catch (err) {
      console.warn("SW register failed:", err);
    }
  }

  function loadProfile() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEYS.PROFILE));
      if (saved && saved.id) return saved;
    } catch (_) {}
    const fresh = {
      id: "u_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36),
      name: ""
    };
    localStorage.setItem(STORAGE_KEYS.PROFILE, JSON.stringify(fresh));
    return fresh;
  }

  function saveProfile() {
    localStorage.setItem(STORAGE_KEYS.PROFILE, JSON.stringify(profile));
    updateMyStatusAvatar();
  }

  function loadRooms() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEYS.ROOMS));
      if (Array.isArray(saved)) return saved;
    } catch (_) {}
    return [];
  }

  function saveRooms() {
    localStorage.setItem(STORAGE_KEYS.ROOMS, JSON.stringify(rooms));
  }

  function loadSeenStatusIds() {
    try {
      const arr = JSON.parse(localStorage.getItem(STORAGE_KEYS.SEEN_STATUSES));
      return new Set(Array.isArray(arr) ? arr : []);
    } catch (_) {
      return new Set();
    }
  }

  function saveSeenStatusIds() {
    try {
      localStorage.setItem(STORAGE_KEYS.SEEN_STATUSES, JSON.stringify([...seenStatusIds].slice(-300)));
    } catch (_) {}
  }

  function cleanSupabaseUrl(raw) {
    return (raw || "").trim().replace(/\/rest\/v1\/?$/i, "").replace(/\/+$/, "");
  }

  function getConfigFileCreds() {
    const url = cleanSupabaseUrl(window.APP_CONFIG && window.APP_CONFIG.SUPABASE_URL);
    const key = ((window.APP_CONFIG && window.APP_CONFIG.SUPABASE_ANON_KEY) || "").trim();
    const vapid = ((window.APP_CONFIG && window.APP_CONFIG.VAPID_PUBLIC_KEY) || "").trim();
    return { url, key, vapid };
  }

  function getSupabaseCreds() {
    let { url, key, vapid } = getConfigFileCreds();
    try {
      const override = JSON.parse(localStorage.getItem(STORAGE_KEYS.SB_OVERRIDE));
      if (override && override.url && override.key) {
        url = cleanSupabaseUrl(override.url);
        key = override.key.trim();
      }
    } catch (_) {}
    return { url, key, vapid };
  }

  function isConfigured(creds) {
    return (
      creds.url.startsWith("https://") &&
      creds.url.includes(".supabase.co") &&
      creds.key.length > 20 &&
      !creds.url.includes("PASTE_YOUR") &&
      !creds.key.includes("PASTE_YOUR")
    );
  }

  async function initSupabase() {
    cleanupAllChannels();
    const creds = getSupabaseCreds();

    if (!window.supabase || typeof window.supabase.createClient !== "function") {
      sb = null;
      setConnStatus("No Internet", "err");
      showBanner("No internet connection.", "Connect to mobile data or Wi-Fi and refresh.");
      return;
    }

    if (!isConfigured(creds)) {
      sb = null;
      setConnStatus("Setup Needed", "warn");
      showBanner(
        "Supabase not connected yet.",
        "Paste your Supabase Project URL & Publishable Key in config.js or Settings (⚙)."
      );
      return;
    }

    setConnStatus("Connecting...", "warn");
    try {
      sb = window.supabase.createClient(creds.url, creds.key, {
        realtime: { params: { eventsPerSecond: 10 } }
      });

      const { error } = await sb.from("messages").select("id, delivered_at, seen_at").limit(1);
      if (error) {
        console.error("Supabase check error:", error);
        if (error.code === "42P01" || error.code === "42703" || (error.message && error.message.includes("column"))) {
          setConnStatus("Run setup_v3.sql", "err");
          showBanner(
            "Database needs v3 upgrade.",
            "Paste setup_v3.sql into Supabase -> SQL Editor and tap Run."
          );
        } else {
          setConnStatus("Key Error", "err");
          showBanner(
            "Could not connect to Supabase.",
            "Check Project URL (no /rest/v1/) & Publishable Key in config.js or Settings (⚙)."
          );
        }
        return;
      }

      setupBanner.classList.add("hidden");
      setConnStatus("Online 24/7", "ok");

      subscribeAllRooms();
      subscribeStatuses();
      await syncAllRoomsDeliveryAndPreviews();
      await loadStatuses();
      await syncPushSubscriptionSilently();

      if (activeRoom) {
        await loadRoomMessages(activeRoom.code);
      }
    } catch (err) {
      console.error(err);
      sb = null;
      setConnStatus("Config Error", "err");
      showToast("Invalid Supabase URL or Key.");
    }
  }

  function showBanner(title, desc) {
    setupBannerTitle.textContent = title;
    setupBannerDesc.textContent = desc;
    setupBanner.classList.remove("hidden");
  }

  function setConnStatus(text, type) {
    connPill.textContent = text;
    connPill.className = "pill pill-" + type;
  }

  // ================= PUSH NOTIFICATIONS (TOP BAR + BACKGROUND) =================
  function updateNotificationUI() {
    const supported = "Notification" in window;
    if (!supported) {
      notifIcon.textContent = "🔕";
      notifBanner.classList.add("hidden");
      $("notif-status-text").textContent = "Browser notifications not supported here.";
      return;
    }

    const perm = Notification.permission;
    if (perm === "granted") {
      notifIcon.textContent = "🔔";
      notifBanner.classList.add("hidden");
      $("notif-status-text").textContent = "Enabled! Alerts appear in your phone top bar.";
      $("btn-settings-notif").textContent = "Refresh";
    } else if (perm === "denied") {
      notifIcon.textContent = "🔕";
      notifBanner.classList.add("hidden");
      $("notif-status-text").textContent = "Blocked in Chrome Site Settings. Allow notifications there.";
      $("btn-settings-notif").textContent = "Blocked";
    } else {
      notifIcon.textContent = "🔕";
      notifBanner.classList.remove("hidden");
      $("notif-status-text").textContent = "Tap Enable to receive top-bar phone notifications.";
      $("btn-settings-notif").textContent = "Enable";
    }
  }

  async function enablePhoneNotifications() {
    if (!("Notification" in window)) {
      showToast("Open CodeChat in Chrome / installed Home Screen app for notifications.");
      return;
    }
    const permission = await Notification.requestPermission();
    updateNotificationUI();
    if (permission !== "granted") {
      showToast("Notification permission not granted.");
      return;
    }

    const ok = await subscribeDeviceToPush(true);
    if (ok) {
      showToast("🔔 Top-bar notifications enabled!");
    } else {
      showToast("🔔 Live notifications enabled!");
    }
  }

  async function syncPushSubscriptionSilently() {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    await subscribeDeviceToPush(false);
  }

  async function subscribeDeviceToPush(verbose) {
    if (!sb || !swReg || !("PushManager" in window)) return false;
    const creds = getSupabaseCreds();
    if (!creds.vapid) return false;

    try {
      let sub = await swReg.pushManager.getSubscription();
      if (!sub) {
        sub = await swReg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(creds.vapid)
        });
      }
      const subJson = sub.toJSON();
      if (!subJson || !subJson.endpoint || !subJson.keys) return false;

      const roomCodes = rooms.map((r) => r.code);
      const { error } = await sb.from("push_subscriptions").upsert(
        {
          user_id: profile.id,
          user_name: profile.name || "Friend",
          endpoint: subJson.endpoint,
          p256dh: subJson.keys.p256dh,
          auth: subJson.keys.auth,
          room_codes: roomCodes,
          updated_at: new Date().toISOString()
        },
        { onConflict: "endpoint" }
      );
      if (error) {
        console.warn("Push sub save error:", error);
        return false;
      }
      return true;
    } catch (err) {
      if (verbose) console.warn("Push subscribe error:", err);
      return false;
    }
  }

  function triggerRemotePush(roomCode, title, message, messageId = "", type = "message") {
    if (!sb) return;
    const creds = getSupabaseCreds();
    // Non-blocking call to optional free Supabase Edge Function "send-push"
    sb.functions
      .invoke("send-push", {
        body: {
          roomCode,
          senderId: profile.id,
          title,
          message,
          messageId,
          type,
          publicKey: creds.key
        }
      })
      .catch(() => {});
  }

  function showLocalNotification(title, body, roomCode) {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    const isVisibleChat =
      document.visibilityState === "visible" &&
      activeRoom &&
      activeRoom.code === roomCode;
    if (isVisibleChat) return;

    if (swReg && swReg.showNotification) {
      swReg
        .showNotification(title, {
          body,
          icon: "./icon.svg",
          badge: "./icon.svg",
          tag: "room-" + roomCode,
          renotify: true,
          vibrate: [160, 70, 160],
          data: { roomCode }
        })
        .catch(() => {});
    } else {
      try {
        new Notification(title, { body, icon: "./icon.svg" });
      } catch (_) {}
    }
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
    const rawData = atob(base64);
    const out = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; ++i) {
      out[i] = rawData.charCodeAt(i);
    }
    return out;
  }

  // ================= REALTIME SUBSCRIPTIONS + INSTAGRAM GREEN DOT PRESENCE =================
  function cleanupAllChannels() {
    if (sb) {
      roomChannels.forEach((ch) => {
        try { sb.removeChannel(ch); } catch (_) {}
      });
      if (statusChannel) {
        try { sb.removeChannel(statusChannel); } catch (_) {}
      }
    }
    roomChannels.clear();
    onlinePeersByRoom.clear();
    statusChannel = null;
  }

  function subscribeAllRooms() {
    if (!sb) return;
    rooms.forEach((room) => subscribeRoom(room.code));
  }

  function subscribeRoom(roomCode) {
    if (!sb || roomChannels.has(roomCode)) return;

    const channel = sb
      .channel("room:" + roomCode, {
        config: {
          broadcast: { self: false },
          presence: { key: profile.id }
        }
      })
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "messages",
          filter: "room_code=eq." + roomCode
        },
        (payload) => {
          handleIncomingMessage(payload.new, true);
        }
      )
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "messages",
          filter: "room_code=eq." + roomCode
        },
        (payload) => {
          handleUpdatedMessage(payload.new);
        }
      )
      .on("broadcast", { event: "call-signal" }, ({ payload }) => {
        handleCallSignal(roomCode, payload);
      })
      .on("presence", { event: "sync" }, () => {
        updateRoomPresenceState(roomCode, channel.presenceState());
      })
      .subscribe(async (status) => {
        if (status === "SUBSCRIBED" && document.visibilityState === "visible") {
          try {
            await channel.track({
              user_id: profile.id,
              name: profile.name || "Friend",
              online_at: new Date().toISOString()
            });
          } catch (_) {}
        }
      });

    roomChannels.set(roomCode, channel);
  }

  function updateRoomPresenceState(roomCode, state) {
    const others = [];
    Object.values(state || {}).forEach((entries) => {
      if (Array.isArray(entries)) {
        entries.forEach((e) => {
          if (e && e.user_id && e.user_id !== profile.id) {
            if (!others.some((o) => o.user_id === e.user_id)) {
              others.push({ user_id: e.user_id, name: e.name || "Friend" });
            }
          }
        });
      }
    });
    onlinePeersByRoom.set(roomCode, others);
    renderRoomList();
    if (activeRoom && activeRoom.code === roomCode) {
      updateChatHeaderPresence();
    }
  }

  function isRoomPeerActive(roomCode) {
    const peers = onlinePeersByRoom.get(roomCode);
    return Array.isArray(peers) && peers.length > 0;
  }

  function updateChatHeaderPresence() {
    if (!activeRoom) return;
    const active = isRoomPeerActive(activeRoom.code);
    chatActiveDot.classList.toggle("hidden", !active);
    if (active) {
      chatCodeSub.textContent = "● Active now";
      chatCodeSub.classList.add("active-text");
    } else {
      chatCodeSub.textContent = "Code: " + activeRoom.code;
      chatCodeSub.classList.remove("active-text");
    }
  }

  function syncPresenceVisibility() {
    roomChannels.forEach((ch) => {
      try {
        if (document.visibilityState === "visible") {
          ch.track({
            user_id: profile.id,
            name: profile.name || "Friend",
            online_at: new Date().toISOString()
          });
        } else {
          ch.untrack();
        }
      } catch (_) {}
    });
  }

  function unsubscribeRoom(roomCode) {
    const ch = roomChannels.get(roomCode);
    if (ch && sb) {
      try { sb.removeChannel(ch); } catch (_) {}
    }
    roomChannels.delete(roomCode);
    onlinePeersByRoom.delete(roomCode);
  }

  // ================= SYNC DELIVERY & PREVIEWS ON APP OPEN =================
  async function syncAllRoomsDeliveryAndPreviews() {
    if (!sb || rooms.length === 0) return;
    const codes = rooms.map((r) => r.code);
    const nowIso = new Date().toISOString();

    // Mark all undelivered incoming messages across my rooms as DELIVERED (Double Black Tick)
    try {
      await sb
        .from("messages")
        .update({ delivered_at: nowIso })
        .in("room_code", codes)
        .neq("sender_id", profile.id)
        .is("delivered_at", null);
    } catch (_) {}

    // Refresh latest message preview for each room
    for (const room of rooms) {
      try {
        const { data } = await sb
          .from("messages")
          .select("*")
          .eq("room_code", room.code)
          .order("created_at", { ascending: false })
          .limit(1);
        if (data && data[0]) {
          updateRoomPreview(room.code, data[0], false);
        }
      } catch (_) {}
    }
  }

  async function markRoomMessagesDelivered(roomCode) {
    if (!sb) return;
    try {
      await sb
        .from("messages")
        .update({ delivered_at: new Date().toISOString() })
        .eq("room_code", roomCode)
        .neq("sender_id", profile.id)
        .is("delivered_at", null);
    } catch (_) {}
  }

  async function markRoomMessagesSeen(roomCode) {
    if (!sb || document.visibilityState !== "visible") return;
    const nowIso = new Date().toISOString();
    try {
      // Ensure delivered_at is set first if null
      await sb
        .from("messages")
        .update({ delivered_at: nowIso, seen_at: nowIso })
        .eq("room_code", roomCode)
        .neq("sender_id", profile.id)
        .is("delivered_at", null);

      await sb
        .from("messages")
        .update({ seen_at: nowIso })
        .eq("room_code", roomCode)
        .neq("sender_id", profile.id)
        .is("seen_at", null);
    } catch (_) {}
  }

  // ================= INVITER & NEW JOINER WELCOME SYSTEM =================
  async function registerRoomMembership(roomCode) {
    if (!sb || !profile.name) return;
    try {
      const { data: members, error } = await sb
        .from("room_members")
        .select("*")
        .eq("room_code", roomCode);

      if (error) return;
      const list = members || [];
      const alreadyMember = list.some((m) => m.user_id === profile.id);
      if (alreadyMember) return;

      if (list.length === 0) {
        // First person in this code = Inviter / Creator
        await sb.from("room_members").insert({
          room_code: roomCode,
          user_id: profile.id,
          user_name: profile.name,
          role: "creator"
        });
      } else {
        // Brand-new friend joining an existing secret code!
        const creator = list.find((m) => m.role === "creator") || list[0];
        const inviterName = (creator && creator.user_name) || "your friend";

        await sb.from("room_members").insert({
          room_code: roomCode,
          user_id: profile.id,
          user_name: profile.name,
          role: "member"
        });

        const welcomeText = `🎉 ${profile.name} joined the chat using code ${roomCode}! Welcome ${profile.name} & ${inviterName} 👋`;

        const { data: sysMsg } = await sb
          .from("messages")
          .insert({
            room_code: roomCode,
            sender_id: profile.id,
            sender_name: profile.name,
            msg_type: "welcome",
            content: welcomeText
          })
          .select()
          .single();

        if (sysMsg) handleIncomingMessage(sysMsg, false);

        // Inform Joiner immediately
        showToast(`👋 Welcome ${profile.name}! You joined ${inviterName}'s chat.`);

        // Inform Inviter via Push Notification (even if inviter's app is closed!)
        triggerRemotePush(
          roomCode,
          `🎉 ${profile.name} joined your chat!`,
          `${profile.name} just joined using your secret code ${roomCode}. Tap to welcome them!`,
          sysMsg ? sysMsg.id : "",
          "join"
        );
      }
    } catch (err) {
      console.warn("Membership check error:", err);
    }
  }

  // ================= ROOM LIST =================
  function normalizeCode(raw) {
    return raw.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "");
  }

  function renderRoomList() {
    roomListEl.innerHTML = "";
    let totalUnread = 0;

    if (rooms.length === 0) {
      emptyRoomsEl.classList.remove("hidden");
      $("tab-chats-badge").classList.add("hidden");
      return;
    }
    emptyRoomsEl.classList.add("hidden");

    const sorted = [...rooms].sort((a, b) => (b.lastTime || 0) - (a.lastTime || 0));
    sorted.forEach((room) => {
      totalUnread += room.unread || 0;
      const active = isRoomPeerActive(room.code);
      const item = document.createElement("div");
      item.className = "room-item";
      item.innerHTML = `
        <div class="avatar-wrap">
          <div class="avatar">${escapeHtml((room.name || room.code)[0] || "?")}</div>
          ${active ? `<span class="online-dot" title="Active now"></span>` : ""}
        </div>
        <div class="room-info">
          <div class="room-row-top">
            <div class="room-name">${escapeHtml(room.name)}</div>
            <div class="room-time">${room.lastTime ? formatShortTime(room.lastTime) : ""}</div>
          </div>
          <div class="room-row-bot">
            <div class="room-preview">${active ? `<span class="active-text">Active now • </span>` : ""}${escapeHtml(room.lastMsg || "Code: " + room.code)}</div>
            ${room.unread > 0 ? `<span class="unread-badge">${room.unread}</span>` : ""}
          </div>
        </div>
      `;
      item.addEventListener("click", () => openRoom(room.code));
      roomListEl.appendChild(item);
    });

    const badge = $("tab-chats-badge");
    if (totalUnread > 0) {
      badge.textContent = totalUnread;
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }
  }

  async function addOrOpenRoom(name, rawCode) {
    const code = normalizeCode(rawCode);
    if (!code || code.length < 3) {
      showToast("Enter a code with at least 3 letters/numbers.");
      return;
    }
    if (!profile.name) {
      modalAddRoom.classList.add("hidden");
      openSettingsModal(true);
      showToast("Enter your display name first.");
      return;
    }

    const cleanName = name.trim() || code;
    let existing = rooms.find((r) => r.code === code);
    if (existing) {
      existing.name = cleanName;
    } else {
      existing = {
        code,
        name: cleanName,
        lastMsg: "Permanent code ready",
        lastTime: Date.now(),
        unread: 0
      };
      rooms.unshift(existing);
      subscribeRoom(code);
    }
    saveRooms();
    renderRoomList();
    modalAddRoom.classList.add("hidden");

    // Sync push subscription rooms + register creator/joiner welcome + refresh statuses
    syncPushSubscriptionSilently();
    await registerRoomMembership(code);
    loadStatuses();
    openRoom(code);
  }

  async function openRoom(code) {
    const room = rooms.find((r) => r.code === code);
    if (!room) return;

    activeRoom = room;
    room.unread = 0;
    saveRooms();
    renderRoomList();

    chatAvatar.textContent = (room.name || room.code)[0] || "?";
    chatTitle.textContent = room.name;
    updateChatHeaderPresence();

    viewChat.classList.add("active");
    try {
      history.pushState({ codechatView: "chat", code }, "");
    } catch (_) {}

    renderedMsgIds.clear();
    messagesEl.innerHTML = "";

    const cached = loadCachedMessages(code);
    if (cached.length > 0) {
      renderMessagesList(cached);
    }

    await loadRoomMessages(code);
    await markRoomMessagesSeen(code);
  }

  function closeRoom(fromPopState = false) {
    if (!activeRoom) return;
    activeRoom = null;
    viewChat.classList.remove("active");
    if (mediaRecorder && mediaRecorder.state === "recording") {
      cancelRecording();
    }
    if (!fromPopState && history.state && history.state.codechatView === "chat") {
      try { history.back(); } catch (_) {}
    }
  }

  // ================= MESSAGES & WHATSAPP TICKS =================
  function loadCachedMessages(code) {
    try {
      const data = JSON.parse(localStorage.getItem(STORAGE_KEYS.CACHE_PREFIX + code));
      return Array.isArray(data) ? data : [];
    } catch (_) {
      return [];
    }
  }

  function saveCachedMessages(code, list) {
    try {
      localStorage.setItem(STORAGE_KEYS.CACHE_PREFIX + code, JSON.stringify(list.slice(-150)));
    } catch (_) {}
  }

  async function loadRoomMessages(code) {
    if (!sb) {
      if (messagesEl.children.length === 0) {
        appendSystemBubble("Connect your free Supabase keys in config.js or Settings (⚙) first.");
      }
      return;
    }

    const { data, error } = await sb
      .from("messages")
      .select("*")
      .eq("room_code", code)
      .order("created_at", { ascending: true })
      .limit(300);

    if (error) {
      console.error(error);
      showToast("Database error: Make sure you ran setup_v3.sql in Supabase.");
      return;
    }

    if (!activeRoom || activeRoom.code !== code) return;

    renderedMsgIds.clear();
    messagesEl.innerHTML = "";
    if (!data || data.length === 0) {
      appendSystemBubble("Room ready! Share secret code " + code + " — you'll get a welcome alert when your friend joins.");
    } else {
      data.forEach((m) => {
        processedMsgIds.add(m.id);
        messageMap.set(m.id, m);
      });
      renderMessagesList(data);
      saveCachedMessages(code, data);
      const last = data[data.length - 1];
      updateRoomPreview(code, last, false);
    }
    scrollToBottom();
  }

  function renderMessagesList(list) {
    let lastDateStr = "";
    list.forEach((msg) => {
      messageMap.set(msg.id, msg);
      if (renderedMsgIds.has(msg.id)) return;
      const d = new Date(msg.created_at || Date.now());
      const dateStr = d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
      if (dateStr !== lastDateStr) {
        const chip = document.createElement("div");
        chip.className = "date-chip";
        chip.textContent = dateStr;
        messagesEl.appendChild(chip);
        lastDateStr = dateStr;
      }
      appendMessageBubble(msg);
    });
    scrollToBottom();
  }

  function handleIncomingMessage(msg, fromRealtime) {
    if (!msg || !msg.room_code || !msg.id) return;
    const alreadySeen = processedMsgIds.has(msg.id);
    processedMsgIds.add(msg.id);
    messageMap.set(msg.id, msg);

    const isMine = msg.sender_id === profile.id;
    const isCurrentRoom = activeRoom && activeRoom.code === msg.room_code;

    // Update local cache
    const cached = loadCachedMessages(msg.room_code);
    const idx = cached.findIndex((m) => m.id === msg.id);
    if (idx >= 0) cached[idx] = msg;
    else cached.push(msg);
    saveCachedMessages(msg.room_code, cached);

    if (!alreadySeen) {
      updateRoomPreview(msg.room_code, msg, !isCurrentRoom && !isMine);
    }

    // Delivery & Seen receipts when I am the receiver
    if (!isMine && fromRealtime) {
      if (isCurrentRoom && document.visibilityState === "visible") {
        markRoomMessagesSeen(msg.room_code);
      } else {
        markRoomMessagesDelivered(msg.room_code);
      }

      // Live notification + Welcome toast for inviter
      const room = rooms.find((r) => r.code === msg.room_code);
      const title = msg.msg_type === "welcome"
        ? `🎉 ${msg.sender_name || "Friend"} joined your chat!`
        : (room ? room.name : msg.sender_name || "CodeChat");
      const preview =
        msg.msg_type === "image" ? "📷 Sent a photo" :
        msg.msg_type === "audio" ? "🎤 Sent a voice message" :
        msg.content || "New message";

      if (msg.msg_type === "welcome") {
        showToast(msg.content);
      }
      showLocalNotification(title, preview, msg.room_code);
    }

    if (isCurrentRoom && !renderedMsgIds.has(msg.id)) {
      appendMessageBubble(msg);
      scrollToBottom();
    }
  }

  function handleUpdatedMessage(msg) {
    if (!msg || !msg.id) return;
    messageMap.set(msg.id, msg);

    // Update local cache
    if (msg.room_code) {
      const cached = loadCachedMessages(msg.room_code);
      const idx = cached.findIndex((m) => m.id === msg.id);
      if (idx >= 0) {
        cached[idx] = msg;
        saveCachedMessages(msg.room_code, cached);
      }
    }

    // Live update tick badge on DOM
    const tickEl = document.querySelector(`[data-tick-id="${msg.id}"]`);
    if (tickEl) {
      applyTickStyle(tickEl, msg);
    }
  }

  function applyTickStyle(el, msg) {
    if (msg.seen_at) {
      el.className = "tick-chip tick-seen";
      el.textContent = "✓✓";
      el.title = "Seen";
    } else if (msg.delivered_at) {
      el.className = "tick-chip tick-delivered";
      el.textContent = "✓✓";
      el.title = "Delivered";
    } else {
      el.className = "tick-chip tick-sent";
      el.textContent = "✓";
      el.title = "Sent";
    }
  }

  function openMessageInfo(msgId) {
    const msg = messageMap.get(msgId);
    if (!msg) return;
    let preview = msg.content || "";
    if (msg.msg_type === "image") preview = "📷 Photo";
    else if (msg.msg_type === "audio") preview = "🎤 Voice message";

    $("msg-info-preview").textContent = preview;
    $("msg-info-sent").textContent = formatFullDateTime(msg.created_at);
    $("msg-info-delivered").textContent = msg.delivered_at
      ? formatFullDateTime(msg.delivered_at)
      : "Waiting for receiver's phone...";
    $("msg-info-seen").textContent = msg.seen_at
      ? formatFullDateTime(msg.seen_at)
      : "Not seen yet";

    modalMsgInfo.classList.remove("hidden");
  }

  function updateRoomPreview(code, msg, incrementUnread) {
    const room = rooms.find((r) => r.code === code);
    if (!room) return;
    let preview = msg.content || "";
    if (msg.msg_type === "image") preview = "📷 Photo";
    else if (msg.msg_type === "audio") preview = "🎤 Voice message";

    const prefix =
      msg.msg_type === "welcome" || msg.msg_type === "system"
        ? ""
        : msg.sender_id === profile.id
          ? "You: "
          : "";

    room.lastMsg = prefix + preview;
    room.lastTime = new Date(msg.created_at || Date.now()).getTime();
    if (incrementUnread) {
      room.unread = (room.unread || 0) + 1;
    }
    saveRooms();
    renderRoomList();
  }

  function appendSystemBubble(text, isWelcome = false) {
    const div = document.createElement("div");
    div.className = isWelcome ? "sys-msg welcome-card" : "sys-msg";
    div.textContent = text;
    messagesEl.appendChild(div);
  }

  function appendMessageBubble(msg) {
    if (renderedMsgIds.has(msg.id)) return;
    renderedMsgIds.add(msg.id);

    if (msg.msg_type === "system" || msg.msg_type === "welcome") {
      appendSystemBubble(msg.content, msg.msg_type === "welcome");
      return;
    }

    const isOut = msg.sender_id === profile.id;
    const row = document.createElement("div");
    row.className = "msg-row " + (isOut ? "out" : "in");

    const bubble = document.createElement("div");
    bubble.className = "bubble";

    if (isOut) {
      bubble.addEventListener("click", (e) => {
        if (e.target.tagName === "IMG" || e.target.tagName === "AUDIO") return;
        openMessageInfo(msg.id);
      });
    }

    if (!isOut) {
      const senderEl = document.createElement("div");
      senderEl.className = "sender-label";
      senderEl.textContent = msg.sender_name || "Friend";
      bubble.appendChild(senderEl);
    }

    if (msg.msg_type === "image" && msg.media_url) {
      const img = document.createElement("img");
      img.className = "msg-img";
      img.src = msg.media_url;
      img.loading = "lazy";
      img.alt = "Photo";
      img.addEventListener("click", () => openLightbox(msg.media_url));
      bubble.appendChild(img);
    }

    if (msg.msg_type === "audio" && msg.media_url) {
      const audio = document.createElement("audio");
      audio.className = "msg-audio";
      audio.controls = true;
      audio.preload = "metadata";
      audio.src = msg.media_url;
      bubble.appendChild(audio);
    }

    if (msg.content) {
      const txt = document.createElement("div");
      txt.className = "msg-text";
      txt.textContent = msg.content;
      bubble.appendChild(txt);
    }

    const footer = document.createElement("div");
    footer.className = "msg-footer";

    const timeEl = document.createElement("span");
    timeEl.className = "msg-time";
    timeEl.textContent = formatClockTime(msg.created_at || Date.now());
    footer.appendChild(timeEl);

    if (isOut) {
      const tickEl = document.createElement("span");
      tickEl.dataset.tickId = msg.id;
      applyTickStyle(tickEl, msg);
      footer.appendChild(tickEl);
    }

    bubble.appendChild(footer);
    row.appendChild(bubble);
    messagesEl.appendChild(row);
  }

  async function sendTextMessage() {
    const text = msgInput.value.trim();
    if (!text || !activeRoom) return;
    if (!ensureReady()) return;

    msgInput.value = "";
    autoResizeInput();
    toggleSendIcon();

    const { data, error } = await sb
      .from("messages")
      .insert({
        room_code: activeRoom.code,
        sender_id: profile.id,
        sender_name: profile.name || "Me",
        msg_type: "text",
        content: text
      })
      .select()
      .single();

    if (error) {
      console.error(error);
      showToast("Failed to send message.");
      return;
    }
    if (data) {
      handleIncomingMessage(data, false);
      triggerRemotePush(activeRoom.code, profile.name || "CodeChat", text, data.id, "message");
    }
  }

  // ================= PHOTO SHARING =================
  async function handlePhotoSelected(file) {
    if (!file || !activeRoom) return;
    if (!ensureReady()) return;

    showToast("Uploading photo...");
    try {
      let uploadBlob;
      let contentType = "image/jpeg";
      let ext = "jpg";

      try {
        uploadBlob = await compressImage(file, 1280, 0.78);
      } catch (_) {
        if (file.size > 10 * 1024 * 1024) throw new Error("Image too large");
        uploadBlob = file;
        contentType = file.type || "image/jpeg";
        ext = (file.name.split(".").pop() || "jpg").toLowerCase();
      }

      const path = `${activeRoom.code}/${Date.now()}_${Math.random().toString(36).slice(2, 7)}.${ext}`;
      const { error: upErr } = await sb.storage
        .from("chat-media")
        .upload(path, uploadBlob, { contentType, upsert: false });

      if (upErr) throw upErr;

      const { data: pub } = sb.storage.from("chat-media").getPublicUrl(path);

      const { data, error } = await sb
        .from("messages")
        .insert({
          room_code: activeRoom.code,
          sender_id: profile.id,
          sender_name: profile.name || "Me",
          msg_type: "image",
          content: "",
          media_url: pub.publicUrl
        })
        .select()
        .single();

      if (error) throw error;
      if (data) {
        handleIncomingMessage(data, false);
        triggerRemotePush(activeRoom.code, profile.name || "CodeChat", "📷 Sent a photo", data.id, "message");
      }
    } catch (err) {
      console.error(err);
      showToast("Photo upload failed. Check Supabase storage.");
    } finally {
      photoInput.value = "";
    }
  }

  function compressImage(file, maxDim, quality) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
          let { width, height } = img;
          if (width > maxDim || height > maxDim) {
            if (width >= height) {
              height = Math.round((height * maxDim) / width);
              width = maxDim;
            } else {
              width = Math.round((width * maxDim) / height);
              height = maxDim;
            }
          }
          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, width, height);
          canvas.toBlob(
            (blob) => (blob ? resolve(blob) : reject(new Error("Compression failed"))),
            "image/jpeg",
            quality
          );
        };
        img.onerror = reject;
        img.src = e.target.result;
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  // ================= VOICE MESSAGES =================
  async function startRecording() {
    if (!activeRoom || !ensureReady()) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showToast("Voice notes require HTTPS.");
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeTypes = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"];
      const chosenMime = mimeTypes.find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || "";

      mediaRecorder = chosenMime ? new MediaRecorder(stream, { mimeType: chosenMime }) : new MediaRecorder(stream);
      audioChunks = [];
      recCancelled = false;

      mediaRecorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) audioChunks.push(e.data);
      };

      mediaRecorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        clearInterval(recTimerId);
        recordingBar.classList.add("hidden");
        composerBar.classList.remove("hidden");

        if (recCancelled || audioChunks.length === 0) return;

        const mime = mediaRecorder.mimeType || "audio/webm";
        const ext = mime.includes("mp4") ? "m4a" : mime.includes("ogg") ? "ogg" : "webm";
        const blob = new Blob(audioChunks, { type: mime });
        await uploadVoiceNote(blob, mime, ext);
      };

      mediaRecorder.start();
      recSeconds = 0;
      recTimerEl.textContent = "00:00";
      composerBar.classList.add("hidden");
      recordingBar.classList.remove("hidden");

      recTimerId = setInterval(() => {
        recSeconds++;
        const m = String(Math.floor(recSeconds / 60)).padStart(2, "0");
        const s = String(recSeconds % 60).padStart(2, "0");
        recTimerEl.textContent = `${m}:${s}`;
        if (recSeconds >= 180) stopAndSendRecording();
      }, 1000);
    } catch (err) {
      console.error(err);
      showToast("Microphone permission denied.");
    }
  }

  function cancelRecording() {
    recCancelled = true;
    if (mediaRecorder && mediaRecorder.state === "recording") {
      mediaRecorder.stop();
    }
  }

  function stopAndSendRecording() {
    recCancelled = false;
    if (mediaRecorder && mediaRecorder.state === "recording") {
      mediaRecorder.stop();
    }
  }

  async function uploadVoiceNote(blob, mime, ext) {
    if (!activeRoom || !sb) return;
    showToast("Sending voice note...");
    try {
      const path = `${activeRoom.code}/voice_${Date.now()}.${ext}`;
      const { error: upErr } = await sb.storage
        .from("chat-media")
        .upload(path, blob, { contentType: mime, upsert: false });

      if (upErr) throw upErr;

      const { data: pub } = sb.storage.from("chat-media").getPublicUrl(path);

      const { data, error } = await sb
        .from("messages")
        .insert({
          room_code: activeRoom.code,
          sender_id: profile.id,
          sender_name: profile.name || "Me",
          msg_type: "audio",
          content: "",
          media_url: pub.publicUrl
        })
        .select()
        .single();

      if (error) throw error;
      if (data) {
        handleIncomingMessage(data, false);
        triggerRemotePush(activeRoom.code, profile.name || "CodeChat", "🎤 Sent a voice message", data.id, "message");
      }
    } catch (err) {
      console.error(err);
      showToast("Voice note upload failed.");
    }
  }

  // ================= FRIENDS-ONLY STATUS (TEXT, PHOTO, VIDEO, SONG) =================
  function updateMyStatusAvatar() {
    $("my-status-avatar").textContent = (profile.name || "M")[0].toUpperCase();
  }

  function subscribeStatuses() {
    if (!sb || statusChannel) return;
    statusChannel = sb
      .channel("codechat-statuses")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "statuses" },
        () => {
          loadStatuses();
        }
      )
      .subscribe();
  }

  async function loadStatuses() {
    if (!sb) return;
    const myCodes = rooms.map((r) => r.code);
    const nowIso = new Date().toISOString();

    try {
      // Load my own active statuses + statuses shared with any of my secret room codes
      const [mineRes, friendsRes] = await Promise.all([
        sb
          .from("statuses")
          .select("*")
          .eq("user_id", profile.id)
          .gt("expires_at", nowIso)
          .order("created_at", { ascending: true }),
        myCodes.length > 0
          ? sb
              .from("statuses")
              .select("*")
              .overlaps("visible_rooms", myCodes)
              .neq("user_id", profile.id)
              .gt("expires_at", nowIso)
              .order("created_at", { ascending: true })
          : Promise.resolve({ data: [] })
      ]);

      const merged = [...(mineRes.data || []), ...(friendsRes.data || [])];
      const unique = new Map();
      merged.forEach((s) => unique.set(s.id, s));
      allStatuses = [...unique.values()];
      renderStatusesList();
    } catch (err) {
      console.warn("Load statuses error:", err);
    }
  }

  function renderStatusesList() {
    const myStatuses = allStatuses.filter((s) => s.user_id === profile.id);
    const friendStatuses = allStatuses.filter((s) => s.user_id !== profile.id);

    if (myStatuses.length > 0) {
      const latest = myStatuses[myStatuses.length - 1];
      $("my-status-sub").textContent = `${myStatuses.length} active • ${formatRelativeTime(latest.created_at)}`;
    } else {
      $("my-status-sub").textContent = "Tap + to add text, photo, video or song";
    }

    // Group friend statuses by user_id
    const byUser = new Map();
    friendStatuses.forEach((s) => {
      if (!byUser.has(s.user_id)) byUser.set(s.user_id, []);
      byUser.get(s.user_id).push(s);
    });

    const listEl = $("friends-status-list");
    listEl.innerHTML = "";
    let anyUnseen = false;

    if (byUser.size === 0) {
      $("empty-statuses").classList.remove("hidden");
    } else {
      $("empty-statuses").classList.add("hidden");
      byUser.forEach((list) => {
        const latest = list[list.length - 1];
        const hasUnseen = list.some((s) => !seenStatusIds.has(s.id));
        if (hasUnseen) anyUnseen = true;

        const row = document.createElement("div");
        row.className = "status-row";
        row.innerHTML = `
          <div class="status-ring ${hasUnseen ? "" : "seen"}">
            <div class="avatar sm">${escapeHtml((latest.user_name || "F")[0])}</div>
          </div>
          <div class="status-info">
            <div class="status-name">${escapeHtml(latest.user_name || "Friend")}</div>
            <div class="status-sub">${list.length} update${list.length > 1 ? "s" : ""} • ${formatRelativeTime(latest.created_at)}</div>
          </div>
        `;
        row.addEventListener("click", () => openStatusViewer(list));
        listEl.appendChild(row);
      });
    }

    $("tab-status-dot").classList.toggle("hidden", !anyUnseen);
  }

  function openAddStatusModal() {
    if (!ensureReady()) return;
    if (rooms.length === 0) {
      showToast("Add at least one friend's secret code first so they can see your status!");
      return;
    }
    composerStatusType = "text";
    composerStatusFile = null;
    $("input-status-text").value = "";
    $("input-status-caption").value = "";
    $("status-file-name").textContent = "";
    setStatusComposerType("text");
    modalAddStatus.classList.remove("hidden");
  }

  function setStatusComposerType(type) {
    composerStatusType = type;
    composerStatusFile = null;
    $("status-file-name").textContent = "";
    document.querySelectorAll(".st-type-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.type === type);
    });

    const isText = type === "text";
    $("st-text-group").classList.toggle("hidden", !isText);
    $("st-media-group").classList.toggle("hidden", isText);

    const fileInput = $("input-status-file");
    if (type === "image") {
      fileInput.accept = "image/*";
      $("btn-pick-status-file").textContent = "📷 Tap to choose Photo";
    } else if (type === "video") {
      fileInput.accept = "video/*";
      $("btn-pick-status-file").textContent = "🎬 Tap to choose Video (max 45 MB)";
    } else if (type === "audio") {
      fileInput.accept = "audio/*";
      $("btn-pick-status-file").textContent = "🎵 Tap to choose Song / Audio (max 25 MB)";
    }
  }

  async function postStatus() {
    if (!ensureReady()) return;
    const visibleRooms = rooms.map((r) => r.code);
    if (visibleRooms.length === 0) {
      showToast("Add a friend code first.");
      return;
    }

    const postBtn = $("btn-post-status");
    postBtn.disabled = true;
    postBtn.textContent = "Posting...";

    try {
      let mediaUrl = "";
      let textContent = "";
      let caption = $("input-status-caption").value.trim();

      if (composerStatusType === "text") {
        textContent = $("input-status-text").value.trim();
        if (!textContent) {
          showToast("Write something for your text status.");
          return;
        }
      } else {
        if (!composerStatusFile) {
          showToast("Please choose a file first.");
          return;
        }
        const maxBytes = composerStatusType === "video" ? 45 * 1024 * 1024 : 25 * 1024 * 1024;
        if (composerStatusFile.size > maxBytes) {
          showToast("File too large for free plan limit.");
          return;
        }

        let uploadBlob = composerStatusFile;
        let contentType = composerStatusFile.type || "application/octet-stream";
        let ext = (composerStatusFile.name.split(".").pop() || "bin").toLowerCase();

        if (composerStatusType === "image") {
          try {
            uploadBlob = await compressImage(composerStatusFile, 1280, 0.8);
            contentType = "image/jpeg";
            ext = "jpg";
          } catch (_) {}
        }

        const path = `statuses/${profile.id}_${Date.now()}.${ext}`;
        const { error: upErr } = await sb.storage
          .from("chat-media")
          .upload(path, uploadBlob, { contentType, upsert: false });

        if (upErr) throw upErr;
        const { data: pub } = sb.storage.from("chat-media").getPublicUrl(path);
        mediaUrl = pub.publicUrl;

        if (composerStatusType === "audio" && !caption) {
          caption = composerStatusFile.name.replace(/\.[^.]+$/, "");
        }
      }

      const { error } = await sb.from("statuses").insert({
        user_id: profile.id,
        user_name: profile.name || "Me",
        status_type: composerStatusType,
        text_content: textContent,
        bg_color: composerBgColor,
        media_url: mediaUrl,
        caption,
        visible_rooms: visibleRooms
      });

      if (error) throw error;

      modalAddStatus.classList.add("hidden");
      showToast("✨ Status posted to your friends!");
      await loadStatuses();
    } catch (err) {
      console.error(err);
      showToast("Failed to post status. Make sure setup_v3.sql ran cleanly.");
    } finally {
      postBtn.disabled = false;
      postBtn.textContent = "Post Status";
    }
  }

  function openStatusViewer(list) {
    if (!list || list.length === 0) return;
    viewerStatuses = list;
    viewerIndex = 0;
    statusViewer.classList.remove("hidden");
    renderCurrentStatusSlide();
  }

  function closeStatusViewer() {
    clearTimeout(viewerTimer);
    statusViewer.classList.add("hidden");
    $("sv-content").innerHTML = "";
  }

  function renderCurrentStatusSlide() {
    clearTimeout(viewerTimer);
    const st = viewerStatuses[viewerIndex];
    if (!st) {
      closeStatusViewer();
      return;
    }

    // Progress bars
    const barsEl = $("sv-progress-bars");
    barsEl.innerHTML = viewerStatuses
      .map((_, i) => `<div class="sv-bar-track"><div class="sv-bar-fill ${i <= viewerIndex ? "done" : ""}"></div></div>`)
      .join("");

    $("sv-avatar").textContent = (st.user_name || "F")[0].toUpperCase();
    $("sv-name").textContent = st.user_id === profile.id ? "My Status" : st.user_name;
    $("sv-time").textContent = formatRelativeTime(st.created_at);

    const isMine = st.user_id === profile.id;
    $("btn-delete-status").classList.toggle("hidden", !isMine);

    const contentEl = $("sv-content");
    contentEl.innerHTML = "";

    if (st.status_type === "text") {
      const card = document.createElement("div");
      card.className = "sv-text-card";
      card.style.background = st.bg_color || "#075e54";
      card.textContent = st.text_content || "";
      contentEl.appendChild(card);
      viewerTimer = setTimeout(nextStatusSlide, 6000);
    } else if (st.status_type === "image") {
      const img = document.createElement("img");
      img.className = "sv-media-img";
      img.src = st.media_url;
      img.alt = "Status photo";
      contentEl.appendChild(img);
      viewerTimer = setTimeout(nextStatusSlide, 6500);
    } else if (st.status_type === "video") {
      const video = document.createElement("video");
      video.className = "sv-media-video";
      video.src = st.media_url;
      video.controls = true;
      video.autoplay = true;
      video.playsInline = true;
      video.onended = nextStatusSlide;
      contentEl.appendChild(video);
    } else if (st.status_type === "audio") {
      const wrap = document.createElement("div");
      wrap.className = "sv-song-card";
      wrap.innerHTML = `
        <div class="sv-music-disc">🎵</div>
        <div style="font-size:18px;font-weight:700;text-align:center">${escapeHtml(st.caption || "Song Status")}</div>
      `;
      const audio = document.createElement("audio");
      audio.className = "sv-song-audio";
      audio.src = st.media_url;
      audio.controls = true;
      audio.autoplay = true;
      audio.onended = nextStatusSlide;
      wrap.appendChild(audio);
      contentEl.appendChild(wrap);
    }

    const capEl = $("sv-caption");
    if (st.caption && st.status_type !== "audio") {
      capEl.textContent = st.caption;
      capEl.classList.remove("hidden");
    } else {
      capEl.classList.add("hidden");
    }

    const viewsBar = $("sv-views-bar");
    if (isMine) {
      const viewers = Array.isArray(st.viewers) ? st.viewers : [];
      const names = viewers.map((v) => v.user_name).filter(Boolean).join(", ");
      $("sv-views-text").textContent =
        viewers.length > 0 ? `👁 Seen by ${viewers.length}: ${names}` : "👁 No views yet";
      viewsBar.classList.remove("hidden");
    } else {
      viewsBar.classList.add("hidden");
      recordStatusView(st);
    }
  }

  async function recordStatusView(st) {
    seenStatusIds.add(st.id);
    saveSeenStatusIds();
    renderStatusesList();

    if (!sb) return;
    const viewers = Array.isArray(st.viewers) ? [...st.viewers] : [];
    if (viewers.some((v) => v.user_id === profile.id)) return;
    viewers.push({
      user_id: profile.id,
      user_name: profile.name || "Friend",
      viewed_at: new Date().toISOString()
    });
    st.viewers = viewers;
    try {
      await sb.from("statuses").update({ viewers }).eq("id", st.id);
    } catch (_) {}
  }

  function nextStatusSlide() {
    if (viewerIndex + 1 < viewerStatuses.length) {
      viewerIndex++;
      renderCurrentStatusSlide();
    } else {
      closeStatusViewer();
    }
  }

  function prevStatusSlide() {
    if (viewerIndex > 0) {
      viewerIndex--;
      renderCurrentStatusSlide();
    }
  }

  async function deleteCurrentStatus() {
    const st = viewerStatuses[viewerIndex];
    if (!st || !sb || st.user_id !== profile.id) return;
    try {
      await sb.from("statuses").delete().eq("id", st.id);
      showToast("Status deleted.");
      closeStatusViewer();
      await loadStatuses();
    } catch (_) {
      showToast("Could not delete status.");
    }
  }

  // ================= LIVE VIDEO & VOICE CALLS (WebRTC) =================
  function sendCallSignal(roomCode, payload) {
    const ch = roomChannels.get(roomCode);
    if (!ch) return;
    ch.send({
      type: "broadcast",
      event: "call-signal",
      payload: { ...payload, fromId: profile.id, fromName: profile.name || "Friend" }
    });
  }

  async function startCall(callType) {
    if (!activeRoom || !ensureReady()) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showToast("Calls require HTTPS.");
      return;
    }
    if (currentCall) {
      showToast("Already in a call.");
      return;
    }

    try {
      facingMode = "user";
      localStream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: callType === "video" ? { facingMode } : false
      });

      currentCall = {
        roomCode: activeRoom.code,
        peerName: activeRoom.name,
        callType,
        isCaller: true,
        connected: false
      };

      openCallUI(activeRoom.name, callType, "Calling...");
      createPeerConnection(activeRoom.code);

      sendCallSignal(activeRoom.code, { signalType: "call-invite", callType });
      triggerRemotePush(
        activeRoom.code,
        `📞 Incoming ${callType === "video" ? "Video" : "Voice"} Call`,
        `${profile.name || "Friend"} is calling you on CodeChat`,
        "",
        "call"
      );

      clearTimeout(callTimeoutId);
      callTimeoutId = setTimeout(() => {
        if (currentCall && !currentCall.connected) {
          showToast("No answer from friend.");
          endCall(true);
        }
      }, 45000);
    } catch (err) {
      console.error(err);
      showToast("Allow camera/mic permission to make a call.");
      endCall(false);
    }
  }

  async function acceptIncomingCall() {
    if (!pendingIncoming) return;
    stopRingtone();
    incomingOverlay.classList.add("hidden");

    const { roomCode, fromName, callType } = pendingIncoming;
    pendingIncoming = null;

    try {
      facingMode = "user";
      localStream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: callType === "video" ? { facingMode } : false
      });

      currentCall = {
        roomCode,
        peerName: fromName,
        callType,
        isCaller: false,
        connected: false
      };

      openCallUI(fromName, callType, "Connecting...");
      createPeerConnection(roomCode);
      sendCallSignal(roomCode, { signalType: "call-accept", callType });
    } catch (err) {
      console.error(err);
      showToast("Could not access camera/microphone.");
      sendCallSignal(roomCode, { signalType: "call-reject" });
      endCall(false);
    }
  }

  function rejectIncomingCall() {
    stopRingtone();
    incomingOverlay.classList.add("hidden");
    if (pendingIncoming) {
      sendCallSignal(pendingIncoming.roomCode, { signalType: "call-reject" });
      pendingIncoming = null;
    }
  }

  function createPeerConnection(roomCode) {
    iceQueue = [];
    pc = new RTCPeerConnection(ICE_SERVERS);

    if (localStream) {
      localStream.getTracks().forEach((track) => pc.addTrack(track, localStream));
      localVideo.srcObject = localStream;
      localVideo.play().catch(() => {});
    }

    pc.ontrack = (event) => {
      if (event.streams && event.streams[0]) {
        remoteVideo.muted = false;
        remoteVideo.srcObject = event.streams[0];
        remoteVideo.play().catch(() => {});
        if (currentCall) currentCall.connected = true;
        clearTimeout(callTimeoutId);
        updateCallStatus("Connected");
      }
    };

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        sendCallSignal(roomCode, { signalType: "ice-candidate", candidate: event.candidate });
      }
    };

    pc.onconnectionstatechange = () => {
      if (!pc) return;
      if (pc.connectionState === "connected") {
        if (currentCall) currentCall.connected = true;
        clearTimeout(callTimeoutId);
        updateCallStatus("Connected");
      } else if (["disconnected", "failed", "closed"].includes(pc.connectionState)) {
        endCall(false);
      }
    };
  }

  async function handleCallSignal(roomCode, payload) {
    if (!payload || payload.fromId === profile.id) return;
    const type = payload.signalType;

    if (type === "call-invite") {
      if (currentCall || pendingIncoming) {
        sendCallSignal(roomCode, { signalType: "call-busy" });
        return;
      }
      const room = rooms.find((r) => r.code === roomCode);
      const displayName = (room && room.name) || payload.fromName || "Friend";
      pendingIncoming = { roomCode, fromName: displayName, callType: payload.callType || "video" };
      $("incoming-caller-name").textContent = displayName;
      $("incoming-call-type").textContent =
        pendingIncoming.callType === "video" ? "Incoming Video Call..." : "Incoming Voice Call...";
      incomingOverlay.classList.remove("hidden");
      startRingtone();
      return;
    }

    if (type === "call-reject" || type === "call-busy") {
      if (currentCall && currentCall.roomCode === roomCode) {
        showToast(type === "call-busy" ? "Friend is busy." : "Call declined.");
        endCall(false);
      }
      return;
    }

    if (type === "call-end") {
      if (pendingIncoming && pendingIncoming.roomCode === roomCode) {
        stopRingtone();
        incomingOverlay.classList.add("hidden");
        pendingIncoming = null;
      }
      if (currentCall && currentCall.roomCode === roomCode) {
        showToast("Call ended.");
        endCall(false);
      }
      return;
    }

    if (type === "call-accept") {
      if (!currentCall || currentCall.roomCode !== roomCode || !pc) return;
      clearTimeout(callTimeoutId);
      updateCallStatus("Connecting...");
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        sendCallSignal(roomCode, { signalType: "webrtc-offer", sdp: offer });
      } catch (err) {
        console.error(err);
      }
      return;
    }

    if (type === "webrtc-offer") {
      if (!currentCall || currentCall.roomCode !== roomCode || !pc) return;
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
        await flushIceQueue();
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        sendCallSignal(roomCode, { signalType: "webrtc-answer", sdp: answer });
      } catch (err) {
        console.error(err);
      }
      return;
    }

    if (type === "webrtc-answer") {
      if (!currentCall || currentCall.roomCode !== roomCode || !pc) return;
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
        await flushIceQueue();
      } catch (err) {
        console.error(err);
      }
      return;
    }

    if (type === "ice-candidate" && payload.candidate) {
      if (!pc) return;
      try {
        if (pc.remoteDescription && pc.remoteDescription.type) {
          await pc.addIceCandidate(new RTCIceCandidate(payload.candidate));
        } else {
          iceQueue.push(payload.candidate);
        }
      } catch (err) {
        console.error(err);
      }
    }
  }

  async function flushIceQueue() {
    while (iceQueue.length > 0 && pc) {
      const c = iceQueue.shift();
      try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch (_) {}
    }
  }

  function openCallUI(peerName, callType, statusText) {
    micMuted = false;
    camOff = callType !== "video";
    $("btn-toggle-mic").classList.remove("off");
    $("btn-toggle-cam").classList.remove("off");
    $("btn-toggle-cam").classList.toggle("hidden", callType !== "video");
    $("btn-flip-cam").classList.toggle("hidden", callType !== "video");
    localVideo.classList.toggle("hidden", callType !== "video");
    callAudioBg.classList.toggle("hidden", callType === "video");

    $("call-avatar-lg").textContent = (peerName || "F")[0];
    $("call-peer-name").textContent = peerName;
    $("call-top-name").textContent = peerName;
    updateCallStatus(statusText);
    callOverlay.classList.remove("hidden");
  }

  function updateCallStatus(text) {
    $("call-top-status").textContent = text;
    $("call-status-text").textContent = text;
  }

  function endCall(notifyPeer = true) {
    clearTimeout(callTimeoutId);
    if (notifyPeer && currentCall) {
      sendCallSignal(currentCall.roomCode, { signalType: "call-end" });
    }
    if (pc) {
      try { pc.close(); } catch (_) {}
      pc = null;
    }
    if (localStream) {
      localStream.getTracks().forEach((t) => t.stop());
      localStream = null;
    }
    remoteVideo.srcObject = null;
    localVideo.srcObject = null;
    currentCall = null;
    iceQueue = [];
    callOverlay.classList.add("hidden");
  }

  function toggleMic() {
    if (!localStream) return;
    micMuted = !micMuted;
    localStream.getAudioTracks().forEach((t) => (t.enabled = !micMuted));
    $("btn-toggle-mic").classList.toggle("off", micMuted);
  }

  function toggleCam() {
    if (!localStream) return;
    camOff = !camOff;
    localStream.getVideoTracks().forEach((t) => (t.enabled = !camOff));
    $("btn-toggle-cam").classList.toggle("off", camOff);
  }

  async function flipCamera() {
    if (!localStream || !pc || !currentCall || currentCall.callType !== "video") return;
    facingMode = facingMode === "user" ? "environment" : "user";
    try {
      const newStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode }, audio: false });
      const newVideoTrack = newStream.getVideoTracks()[0];
      const sender = pc.getSenders().find((s) => s.track && s.track.kind === "video");
      if (sender) await sender.replaceTrack(newVideoTrack);

      localStream.getVideoTracks().forEach((t) => {
        t.stop();
        localStream.removeTrack(t);
      });
      localStream.addTrack(newVideoTrack);
      localVideo.srcObject = localStream;
    } catch (err) {
      console.error(err);
      showToast("Could not switch camera.");
    }
  }

  function startRingtone() {
    stopRingtone();
    const beep = () => {
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        const ctx = new AudioCtx();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = 520;
        gain.gain.value = 0.08;
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        setTimeout(() => { osc.stop(); ctx.close(); }, 350);
      } catch (_) {}
    };
    beep();
    ringInterval = setInterval(beep, 1600);
  }

  function stopRingtone() {
    if (ringInterval) {
      clearInterval(ringInterval);
      ringInterval = null;
    }
  }

  // ================= UI EVENTS & HELPERS =================
  function switchHomeTab(tab) {
    activeTab = tab;
    $("tab-chats").classList.toggle("active", tab === "chats");
    $("tab-status").classList.toggle("active", tab === "status");
    $("panel-chats").classList.toggle("active", tab === "chats");
    $("panel-status").classList.toggle("active", tab === "status");
    if (tab === "status") {
      loadStatuses();
    }
  }

  function bindEvents() {
    window.addEventListener("popstate", () => {
      if (!statusViewer.classList.contains("hidden")) {
        closeStatusViewer();
        return;
      }
      if (activeRoom) closeRoom(true);
    });

    document.addEventListener("visibilitychange", () => {
      syncPresenceVisibility();
      if (document.visibilityState === "visible") {
        if (activeRoom) {
          markRoomMessagesSeen(activeRoom.code);
        } else {
          syncAllRoomsDeliveryAndPreviews();
        }
      }
    });

    window.addEventListener("offline", () => setConnStatus("Offline", "warn"));
    window.addEventListener("online", () => initSupabase());

    // Tabs
    $("tab-chats").addEventListener("click", () => switchHomeTab("chats"));
    $("tab-status").addEventListener("click", () => switchHomeTab("status"));

    // Notifications
    $("btn-notif").addEventListener("click", enablePhoneNotifications);
    $("btn-enable-notif-banner").addEventListener("click", enablePhoneNotifications);
    $("btn-settings-notif").addEventListener("click", enablePhoneNotifications);

    // Home actions
    $("btn-add-room").addEventListener("click", () => {
      $("input-room-name").value = "";
      $("input-room-code").value = "";
      modalAddRoom.classList.remove("hidden");
      $("input-room-name").focus();
    });

    $("btn-gen-code").addEventListener("click", () => {
      const namePart = ($("input-room-name").value || "CHAT")
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, "")
        .slice(0, 6) || "CHAT";
      const rand = Math.floor(1000 + Math.random() * 9000);
      $("input-room-code").value = `${namePart}-${rand}`;
    });

    $("btn-cancel-room").addEventListener("click", () => modalAddRoom.classList.add("hidden"));
    $("btn-save-room").addEventListener("click", () => {
      addOrOpenRoom($("input-room-name").value, $("input-room-code").value);
    });

    // Status actions
    $("my-status-card").addEventListener("click", (e) => {
      if (e.target.id === "btn-add-status-inline") return;
      const mine = allStatuses.filter((s) => s.user_id === profile.id);
      if (mine.length > 0) openStatusViewer(mine);
      else openAddStatusModal();
    });
    $("btn-add-status-inline").addEventListener("click", openAddStatusModal);
    $("btn-add-status").addEventListener("click", openAddStatusModal);
    $("btn-cancel-status").addEventListener("click", () => modalAddStatus.classList.add("hidden"));
    $("btn-post-status").addEventListener("click", postStatus);

    document.querySelectorAll(".st-type-btn").forEach((btn) => {
      btn.addEventListener("click", () => setStatusComposerType(btn.dataset.type));
    });

    document.querySelectorAll(".swatch").forEach((sw) => {
      sw.addEventListener("click", () => {
        composerBgColor = sw.dataset.color;
        $("input-status-text").style.background = composerBgColor;
        document.querySelectorAll(".swatch").forEach((b) => b.classList.toggle("active", b === sw));
      });
    });

    $("btn-pick-status-file").addEventListener("click", () => $("input-status-file").click());
    $("input-status-file").addEventListener("change", (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      composerStatusFile = f;
      const mb = (f.size / (1024 * 1024)).toFixed(2);
      $("status-file-name").textContent = `Selected: ${f.name} (${mb} MB)`;
    });

    $("btn-close-status").addEventListener("click", closeStatusViewer);
    $("btn-delete-status").addEventListener("click", deleteCurrentStatus);
    $("sv-prev-zone").addEventListener("click", prevStatusSlide);
    $("sv-next-zone").addEventListener("click", nextStatusSlide);

    // Message info modal
    $("btn-close-msg-info").addEventListener("click", () => modalMsgInfo.classList.add("hidden"));
    modalMsgInfo.addEventListener("click", (e) => {
      if (e.target.id === "modal-msg-info") modalMsgInfo.classList.add("hidden");
    });

    // Settings
    $("btn-settings").addEventListener("click", () => openSettingsModal(false));
    $("btn-cancel-settings").addEventListener("click", () => modalSettings.classList.add("hidden"));
    $("btn-save-settings").addEventListener("click", () => {
      const name = $("input-my-name").value.trim();
      if (!name) {
        showToast("Please enter your name.");
        return;
      }
      profile.name = name;
      saveProfile();

      const url = cleanSupabaseUrl($("input-sb-url").value);
      const key = $("input-sb-key").value.trim();
      const fileCreds = getConfigFileCreds();
      if (!url && !key) {
        localStorage.removeItem(STORAGE_KEYS.SB_OVERRIDE);
      } else if (url !== fileCreds.url || key !== fileCreds.key) {
        localStorage.setItem(STORAGE_KEYS.SB_OVERRIDE, JSON.stringify({ url, key }));
      }
      modalSettings.classList.add("hidden");
      initSupabase();
      showToast("Saved!");
    });

    // Chat header & room info
    $("btn-back").addEventListener("click", () => closeRoom(false));
    $("chat-header-info").addEventListener("click", openRoomInfoModal);
    $("btn-room-menu").addEventListener("click", openRoomInfoModal);
    $("btn-close-info").addEventListener("click", () => modalRoomInfo.classList.add("hidden"));

    $("btn-copy-code").addEventListener("click", async () => {
      if (!activeRoom) return;
      try {
        await navigator.clipboard.writeText(activeRoom.code);
        showToast("Code copied: " + activeRoom.code);
      } catch (_) {
        showToast("Code: " + activeRoom.code);
      }
    });

    $("btn-share-code").addEventListener("click", async () => {
      if (!activeRoom) return;
      const baseUrl = window.location.origin + window.location.pathname;
      const shareText = `Join me on CodeChat!
App Link: ${baseUrl}
Permanent Code: ${activeRoom.code}`;
      if (navigator.share) {
        try {
          await navigator.share({ title: "CodeChat Invite", text: shareText });
          return;
        } catch (_) {}
      }
      try {
        await navigator.clipboard.writeText(shareText);
        showToast("Invite link & code copied!");
      } catch (_) {
        showToast("Code: " + activeRoom.code);
      }
    });

    $("btn-rename-room").addEventListener("click", () => {
      if (!activeRoom) return;
      const newName = $("input-rename-room").value.trim();
      if (!newName) return;
      activeRoom.name = newName;
      chatTitle.textContent = newName;
      chatAvatar.textContent = newName[0];
      $("info-room-name").textContent = newName;
      saveRooms();
      renderRoomList();
      showToast("Chat renamed.");
    });

    $("btn-remove-room").addEventListener("click", () => {
      if (!activeRoom) return;
      const code = activeRoom.code;
      rooms = rooms.filter((r) => r.code !== code);
      saveRooms();
      unsubscribeRoom(code);
      syncPushSubscriptionSilently();
      modalRoomInfo.classList.add("hidden");
      closeRoom(false);
      renderRoomList();
      showToast("Removed from list.");
    });

    // Messaging composer
    msgInput.addEventListener("input", () => {
      autoResizeInput();
      toggleSendIcon();
    });

    msgInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        sendTextMessage();
      }
    });

    btnSendOrMic.addEventListener("click", () => {
      if (msgInput.value.trim().length > 0) sendTextMessage();
      else startRecording();
    });

    $("btn-rec-cancel").addEventListener("click", cancelRecording);
    $("btn-rec-send").addEventListener("click", stopAndSendRecording);

    // Photos
    $("btn-photo").addEventListener("click", () => photoInput.click());
    photoInput.addEventListener("change", (e) => {
      if (e.target.files && e.target.files[0]) handlePhotoSelected(e.target.files[0]);
    });

    // Calls
    $("btn-video-call").addEventListener("click", () => startCall("video"));
    $("btn-audio-call").addEventListener("click", () => startCall("audio"));
    $("btn-accept-call").addEventListener("click", acceptIncomingCall);
    $("btn-reject-call").addEventListener("click", rejectIncomingCall);
    $("btn-end-call").addEventListener("click", () => endCall(true));
    $("btn-toggle-mic").addEventListener("click", toggleMic);
    $("btn-toggle-cam").addEventListener("click", toggleCam);
    $("btn-flip-cam").addEventListener("click", flipCamera);

    // Lightbox
    $("lightbox-close").addEventListener("click", () => $("lightbox").classList.add("hidden"));
    $("lightbox").addEventListener("click", (e) => {
      if (e.target.id === "lightbox") $("lightbox").classList.add("hidden");
    });
  }

  function openSettingsModal(isFirstRun) {
    $("input-my-name").value = profile.name || "";
    const creds = getSupabaseCreds();
    $("input-sb-url").value = creds.url.includes("PASTE_YOUR") ? "" : creds.url;
    $("input-sb-key").value = creds.key.includes("PASTE_YOUR") ? "" : creds.key;
    $("btn-cancel-settings").classList.toggle("hidden", isFirstRun && !profile.name);
    updateNotificationUI();
    modalSettings.classList.remove("hidden");
  }

  function openRoomInfoModal() {
    if (!activeRoom) return;
    $("info-room-name").textContent = activeRoom.name;
    $("info-room-code").textContent = activeRoom.code;
    $("input-rename-room").value = activeRoom.name;
    modalRoomInfo.classList.remove("hidden");
  }

  function openLightbox(url) {
    $("lightbox-img").src = url;
    $("lightbox-download").href = url;
    $("lightbox").classList.remove("hidden");
  }

  function ensureReady() {
    if (!profile.name) {
      openSettingsModal(true);
      showToast("Enter your name first.");
      return false;
    }
    if (!sb) {
      openSettingsModal(false);
      showToast("Paste your Supabase URL & Publishable Key first.");
      return false;
    }
    return true;
  }

  function autoResizeInput() {
    msgInput.style.height = "auto";
    msgInput.style.height = Math.min(msgInput.scrollHeight, 110) + "px";
  }

  function toggleSendIcon() {
    const hasText = msgInput.value.trim().length > 0;
    iconMic.classList.toggle("hidden", hasText);
    iconSend.classList.toggle("hidden", !hasText);
  }

  function scrollToBottom() {
    requestAnimationFrame(() => {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    });
  }

  function formatClockTime(ts) {
    const d = new Date(ts);
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function formatFullDateTime(ts) {
    if (!ts) return "--";
    const d = new Date(ts);
    return d.toLocaleString([], {
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit"
    });
  }

  function formatShortTime(ts) {
    const d = new Date(ts);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return formatClockTime(ts);
    return d.toLocaleDateString([], { day: "numeric", month: "short" });
  }

  function formatRelativeTime(ts) {
    const diffSec = Math.max(0, Math.floor((Date.now() - new Date(ts).getTime()) / 1000));
    if (diffSec < 60) return "Just now";
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return mins + "m ago";
    const hrs = Math.floor(mins / 60);
    return hrs + "h ago";
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 3400);
  }
})();
