const CACHE_NAME = "codechat-v3";

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = event.request.url;
  if (url.includes("supabase.co") || url.includes("realtime") || url.includes("cdn.jsdelivr.net")) {
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res && res.status === 200 && res.type === "basic") {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});

// ================= BACKGROUND PUSH NOTIFICATION =================
self.addEventListener("push", (event) => {
  let data = {
    title: "CodeChat",
    body: "You have a new message",
    roomCode: "",
    messageId: "",
    type: "message",
    supabaseUrl: "",
    publicKey: ""
  };

  try {
    if (event.data) {
      data = { ...data, ...event.data.json() };
    }
  } catch (_) {
    try {
      data.body = event.data.text();
    } catch (_) {}
  }

  const tasks = [];

  // 1. Mark message as DELIVERED (Double Black Tick) right from background!
  if (data.messageId && data.supabaseUrl && data.publicKey) {
    const patchUrl =
      data.supabaseUrl.replace(/\/+$/, "") +
      "/rest/v1/messages?id=eq." +
      encodeURIComponent(data.messageId) +
      "&delivered_at=is.null";

    tasks.push(
      fetch(patchUrl, {
        method: "PATCH",
        headers: {
          "apikey": data.publicKey,
          "Authorization": "Bearer " + data.publicKey,
          "Content-Type": "application/json",
          "Prefer": "return=minimal"
        },
        body: JSON.stringify({ delivered_at: new Date().toISOString() })
      }).catch(() => {})
    );
  }

  // 2. Show Android top-bar notification (even when app is closed)
  tasks.push(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
      const focused = clientList.some((c) => c.focused && c.visibilityState === "visible");
      if (focused && data.type === "message") {
        // User is already actively looking at the app
        return;
      }
      return self.registration.showNotification(data.title || "CodeChat", {
        body: data.body || "New message",
        icon: "./icon.svg",
        badge: "./icon.svg",
        tag: data.roomCode ? "room-" + data.roomCode : "codechat-alert",
        renotify: true,
        vibrate: data.type === "call" ? [300, 150, 300, 150, 300] : [180, 80, 180],
        data: { roomCode: data.roomCode || "", type: data.type || "message" }
      });
    })
  );

  event.waitUntil(Promise.all(tasks));
});

// ================= NOTIFICATION TAP -> OPEN CHAT =================
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const roomCode = (event.notification.data && event.notification.data.roomCode) || "";
  const targetUrl = roomCode
    ? "./index.html?room=" + encodeURIComponent(roomCode)
    : "./index.html";

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ("focus" in client) {
          client.focus();
          if (roomCode) {
            client.postMessage({ type: "OPEN_ROOM", roomCode });
          }
          return;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
