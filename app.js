(() => {
  "use strict";

  // ================= STATE & STORAGE KEYS =================
  const STORAGE_KEYS = {
    PROFILE: "codechat_profile_v1",
    ROOMS: "codechat_rooms_v1",
    SB_OVERRIDE: "codechat_sb_override_v1",
    CACHE_PREFIX: "codechat_msgs_"
  };

  let sb = null;
  let profile = loadProfile();
  let rooms = loadRooms();
  let activeRoom = null;
  let renderedMsgIds = new Set();
  let processedMsgIds = new Set();
  let roomChannels = new Map();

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
  const roomListEl = $("room-list");
  const emptyRoomsEl = $("empty-rooms");

  const chatAvatar = $("chat-avatar");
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

  // Modals
  const modalAddRoom = $("modal-add-room");
  const modalRoomInfo = $("modal-room-info");
  const modalSettings = $("modal-settings");

  // Call overlays
  const incomingOverlay = $("incoming-call-overlay");
  const callOverlay = $("call-overlay");
  const remoteVideo = $("remote-video");
  const localVideo = $("local-video");
  const callAudioBg = $("call-audio-placeholder");

  // ================= INITIALIZATION =================
  init();

  function init() {
    registerServiceWorker();
    bindEvents();
    renderRoomList();

    if (!profile.name) {
      openSettingsModal(true);
    }
    initSupabase();
  }

  function registerServiceWorker() {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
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

  function getConfigFileCreds() {
    const url = ((window.APP_CONFIG && window.APP_CONFIG.SUPABASE_URL) || "").trim();
    const key = ((window.APP_CONFIG && window.APP_CONFIG.SUPABASE_ANON_KEY) || "").trim();
    return { url, key };
  }

  function getSupabaseCreds() {
    let { url, key } = getConfigFileCreds();
    try {
      const override = JSON.parse(localStorage.getItem(STORAGE_KEYS.SB_OVERRIDE));
      if (override && override.url && override.key) {
        url = override.url.trim();
        key = override.key.trim();
      }
    } catch (_) {}
    return { url, key };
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
      showBanner("No internet connection.", "Connect to mobile data or Wi-Fi and refresh the page.");
      return;
    }

    if (!isConfigured(creds)) {
      sb = null;
      setConnStatus("Setup Needed", "warn");
      showBanner(
        "Supabase not connected yet.",
        "Paste your free Supabase URL & Key in config.js or tap Settings (⚙) above."
      );
      return;
    }

    setConnStatus("Connecting...", "warn");
    try {
      sb = window.supabase.createClient(creds.url, creds.key, {
        realtime: { params: { eventsPerSecond: 10 } }
      });

      // Verify connection & verify setup.sql table exists
      const { error } = await sb.from("messages").select("id").limit(1);
      if (error) {
        console.error("Supabase health check error:", error);
        if (error.code === "42P01" || (error.message && error.message.includes("messages"))) {
          setConnStatus("Run setup.sql", "err");
          showBanner(
            "Database table missing.",
            "Open Supabase -> SQL Editor, paste setup.sql, and tap Run."
          );
        } else {
          setConnStatus("Key Error", "err");
          showBanner(
            "Could not connect to Supabase.",
            "Check your Project URL and Public/Anon Key in config.js or Settings (⚙)."
          );
        }
        return;
      }

      setupBanner.classList.add("hidden");
      setConnStatus("Online 24/7", "ok");
      subscribeAllRooms();
      if (activeRoom) {
        loadRoomMessages(activeRoom.code);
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

  // ================= REALTIME SUBSCRIPTIONS =================
  function cleanupAllChannels() {
    if (sb) {
      roomChannels.forEach((ch) => {
        try { sb.removeChannel(ch); } catch (_) {}
      });
    }
    roomChannels.clear();
  }

  function subscribeAllRooms() {
    if (!sb) return;
    rooms.forEach((room) => subscribeRoom(room.code));
  }

  function subscribeRoom(roomCode) {
    if (!sb || roomChannels.has(roomCode)) return;

    const channel = sb
      .channel("room:" + roomCode, {
        config: { broadcast: { self: false } }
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
          handleIncomingMessage(payload.new);
        }
      )
      .on("broadcast", { event: "call-signal" }, ({ payload }) => {
        handleCallSignal(roomCode, payload);
      })
      .subscribe();

    roomChannels.set(roomCode, channel);
  }

  function unsubscribeRoom(roomCode) {
    const ch = roomChannels.get(roomCode);
    if (ch && sb) {
      try { sb.removeChannel(ch); } catch (_) {}
    }
    roomChannels.delete(roomCode);
  }

  // ================= ROOM LIST (MULTIPLE PERMANENT CODES) =================
  function normalizeCode(raw) {
    return raw.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "");
  }

  function renderRoomList() {
    roomListEl.innerHTML = "";
    if (rooms.length === 0) {
      emptyRoomsEl.classList.remove("hidden");
      return;
    }
    emptyRoomsEl.classList.add("hidden");

    const sorted = [...rooms].sort((a, b) => (b.lastTime || 0) - (a.lastTime || 0));
    sorted.forEach((room) => {
      const item = document.createElement("div");
      item.className = "room-item";
      item.innerHTML = `
        <div class="avatar">${escapeHtml((room.name || room.code)[0] || "?")}</div>
        <div class="room-info">
          <div class="room-row-top">
            <div class="room-name">${escapeHtml(room.name)}</div>
            <div class="room-time">${room.lastTime ? formatShortTime(room.lastTime) : ""}</div>
          </div>
          <div class="room-row-bot">
            <div class="room-preview">${escapeHtml(room.lastMsg || "Code: " + room.code)}</div>
            ${room.unread > 0 ? `<span class="unread-badge">${room.unread}</span>` : ""}
          </div>
        </div>
      `;
      item.addEventListener("click", () => openRoom(room.code));
      roomListEl.appendChild(item);
    });
  }

  function addOrOpenRoom(name, rawCode) {
    const code = normalizeCode(rawCode);
    if (!code || code.length < 3) {
      showToast("Enter a code with at least 3 letters/numbers.");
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
    chatCodeSub.textContent = "Code: " + room.code;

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

  // ================= MESSAGES (LOAD, CACHE, SEND) =================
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
        appendSystemBubble("Connect your free Supabase keys in config.js or Settings (⚙) to load & send 24/7 messages.");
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
      showToast("Database error: Make sure you ran setup.sql in Supabase.");
      return;
    }

    if (!activeRoom || activeRoom.code !== code) return;

    renderedMsgIds.clear();
    messagesEl.innerHTML = "";
    if (!data || data.length === 0) {
      appendSystemBubble("Permanent chat ready. Share code " + code + " with your friend!");
    } else {
      data.forEach((m) => processedMsgIds.add(m.id));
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

  function handleIncomingMessage(msg) {
    if (!msg || !msg.room_code || !msg.id) return;
    const alreadySeen = processedMsgIds.has(msg.id);
    processedMsgIds.add(msg.id);

    const isCurrentRoom = activeRoom && activeRoom.code === msg.room_code;

    const cached = loadCachedMessages(msg.room_code);
    if (!cached.some((m) => m.id === msg.id)) {
      cached.push(msg);
      saveCachedMessages(msg.room_code, cached);
    }

    if (!alreadySeen) {
      updateRoomPreview(msg.room_code, msg, !isCurrentRoom && msg.sender_id !== profile.id);
    }

    if (isCurrentRoom && !renderedMsgIds.has(msg.id)) {
      appendMessageBubble(msg);
      scrollToBottom();
    }
  }

  function updateRoomPreview(code, msg, incrementUnread) {
    const room = rooms.find((r) => r.code === code);
    if (!room) return;
    let preview = msg.content || "";
    if (msg.msg_type === "image") preview = "📷 Photo";
    else if (msg.msg_type === "audio") preview = "🎤 Voice message";
    else if (msg.msg_type === "system") preview = msg.content;

    room.lastMsg = (msg.sender_id === profile.id ? "You: " : "") + preview;
    room.lastTime = new Date(msg.created_at || Date.now()).getTime();
    if (incrementUnread) {
      room.unread = (room.unread || 0) + 1;
    }
    saveRooms();
    renderRoomList();
  }

  function appendSystemBubble(text) {
    const div = document.createElement("div");
    div.className = "sys-msg";
    div.textContent = text;
    messagesEl.appendChild(div);
  }

  function appendMessageBubble(msg) {
    if (renderedMsgIds.has(msg.id)) return;
    renderedMsgIds.add(msg.id);

    if (msg.msg_type === "system") {
      appendSystemBubble(msg.content);
      return;
    }

    const isOut = msg.sender_id === profile.id;
    const row = document.createElement("div");
    row.className = "msg-row " + (isOut ? "out" : "in");

    const bubble = document.createElement("div");
    bubble.className = "bubble";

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

    const timeEl = document.createElement("div");
    timeEl.className = "msg-time";
    timeEl.textContent = formatClockTime(msg.created_at || Date.now());
    bubble.appendChild(timeEl);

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
    if (data) handleIncomingMessage(data);
  }

  // ================= PHOTO SHARING (WITH AUTO-COMPRESSION) =================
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
        if (file.size > 6 * 1024 * 1024) {
          throw new Error("Image too large");
        }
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
      if (data) handleIncomingMessage(data);
    } catch (err) {
      console.error(err);
      showToast("Photo upload failed. Check setup.sql storage bucket in Supabase.");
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
      showToast("Voice notes require HTTPS (host on GitHub Pages).");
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
      if (data) handleIncomingMessage(data);
    } catch (err) {
      console.error(err);
      showToast("Voice note upload failed.");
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
      showToast("Calls require HTTPS (host on GitHub Pages).");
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

      sendCallSignal(activeRoom.code, {
        signalType: "call-invite",
        callType
      });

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
        sendCallSignal(roomCode, {
          signalType: "ice-candidate",
          candidate: event.candidate
        });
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
      pendingIncoming = {
        roomCode,
        fromName: displayName,
        callType: payload.callType || "video"
      };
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
      try {
        await pc.addIceCandidate(new RTCIceCandidate(c));
      } catch (_) {}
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
      const newStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode },
        audio: false
      });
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
        setTimeout(() => {
          osc.stop();
          ctx.close();
        }, 350);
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
  function bindEvents() {
    // Android back gesture support
    window.addEventListener("popstate", () => {
      if (activeRoom) {
        closeRoom(true);
      }
    });

    // Network online/offline sync
    window.addEventListener("offline", () => setConnStatus("Offline", "warn"));
    window.addEventListener("online", () => initSupabase());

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

      const url = $("input-sb-url").value.trim();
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
      const shareText = `Join me on CodeChat!
App Link: ${window.location.href}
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
      modalRoomInfo.classList.add("hidden");
      closeRoom(false);
      renderRoomList();
      showToast("Removed from list (cloud history stays safe if you re-add the code).");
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
      if (msgInput.value.trim().length > 0) {
        sendTextMessage();
      } else {
        startRecording();
      }
    });

    $("btn-rec-cancel").addEventListener("click", cancelRecording);
    $("btn-rec-send").addEventListener("click", stopAndSendRecording);

    // Photos
    $("btn-photo").addEventListener("click", () => photoInput.click());
    photoInput.addEventListener("change", (e) => {
      if (e.target.files && e.target.files[0]) {
        handlePhotoSelected(e.target.files[0]);
      }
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
      showToast("Paste your free Supabase URL & Key first.");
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

  function formatShortTime(ts) {
    const d = new Date(ts);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) {
      return formatClockTime(ts);
    }
    return d.toLocaleDateString([], { day: "numeric", month: "short" });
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
    toastTimer = setTimeout(() => el.classList.add("hidden"), 3200);
  }
})();
