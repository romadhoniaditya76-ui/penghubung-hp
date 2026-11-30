const path = require("node:path");
const express = require("express");
const http = require("node:http");
const os = require("node:os");
const QRCode = require("qrcode");
const { Server } = require("socket.io");
const {
  AttemptLimiter,
  JOIN_ATTEMPT_LIMIT,
  JOIN_ATTEMPT_WINDOW_MS,
  JOIN_BLOCK_MS,
  PAIRING_TTL_MS,
  createCode,
  expireUnusedPairings,
  validateSignal
} = require("./lib/pairing");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 64 * 1024 });
const pairings = new Map();
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";
const joinLimiter = new AttemptLimiter({
  limit: JOIN_ATTEMPT_LIMIT,
  windowMs: JOIN_ATTEMPT_WINDOW_MS,
  blockMs: JOIN_BLOCK_MS
});
const qrLimiter = new AttemptLimiter({ limit: 31, windowMs: 60 * 1000, blockMs: 60 * 1000 });

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  let connectSources = "'self'";
  try {
    const host = new URL(`${req.protocol}://${req.get("host")}`).host;
    if (/^([a-z0-9.-]+|\[[0-9a-f:.]+\])(?::\d+)?$/i.test(host)) {
      connectSources += ` ws://${host} wss://${host}`;
    }
  } catch {
    connectSources = "'self'";
  }
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src ${connectSources}; media-src 'self' blob:`
  );
  next();
});
app.use(express.static(path.join(__dirname, "public")));

function getLanAddresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((address) => address && address.family === "IPv4" && !address.internal)
    .map((address) => address.address)
    .filter((address) => !address.startsWith("169.254."));
}

function getMobileUrl(req) {
  const url = new URL(`${req.protocol}://${req.get("host")}`);
  if (["localhost", "127.0.0.1", "::1"].includes(url.hostname)) {
    const addresses = getLanAddresses();
    addresses.sort((left, right) => {
      const priority = (address) => address.startsWith("192.168.") ? 0 : address.startsWith("10.") ? 1 : 2;
      return priority(left) - priority(right);
    });
    if (addresses.length > 0) url.hostname = addresses[0];
  }
  url.pathname = "/mobile";
  return url;
}

function clientIp(socket) {
  return (socket.handshake.address || "unknown").replace(/^::ffff:/, "");
}

function ack(callback, result) {
  if (typeof callback === "function") callback(result);
}

function sendToConnectedSocket(socketId, event, payload) {
  const target = io.sockets.sockets.get(socketId);
  if (target) target.emit(event, payload);
  return Boolean(target);
}

function resetSocketPairing(socket) {
  socket.data.pairingCode = null;
  socket.data.pairingRole = null;
}

function leavePairing(socket) {
  const code = socket.data.pairingCode;
  const role = socket.data.pairingRole;
  const pairing = pairings.get(code);
  if (code) socket.leave(code);

  if (pairing && role === "computer" && pairing.computerId === socket.id) {
    if (pairing.phoneId) {
      sendToConnectedSocket(pairing.phoneId, "pairing:ended", { reason: "computer-disconnected" });
    }
    pairings.delete(pairing.code);
  } else if (pairing && role === "phone" && pairing.phoneId === socket.id) {
    pairing.phoneId = null;
    pairing.status = "waiting";
    sendToConnectedSocket(pairing.computerId, "pairing:phone-left");
  }
  resetSocketPairing(socket);
}

app.get("/api/mobile-url", (req, res) => {
  res.json({ url: getMobileUrl(req).href });
});

app.get("/mobile", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "mobile.html"));
});

app.get("/api/qr", async (req, res, next) => {
  const ip = (req.ip || req.socket.remoteAddress || "unknown").replace(/^::ffff:/, "");
  if (qrLimiter.isBlocked(`qr:${ip}`)) {
    return res.status(429).json({ error: "Terlalu banyak permintaan QR. Coba lagi dalam satu menit." });
  }
  if (qrLimiter.recordFailure(`qr:${ip}`)) {
    return res.status(429).json({ error: "Terlalu banyak permintaan QR. Coba lagi dalam satu menit." });
  }

  const text = req.query.text;
  if (typeof text !== "string" || text.length > 2048) {
    return res.status(400).json({ error: "Isi QR tidak valid." });
  }
  let url;
  try {
    url = new URL(text);
  } catch {
    return res.status(400).json({ error: "Isi QR harus berupa alamat halaman ponsel PhoneConnect." });
  }
  const allowedOrigins = new Set([
    `${req.protocol}://${req.get("host")}`,
    getMobileUrl(req).origin
  ]);
  if (
    !allowedOrigins.has(url.origin) ||
    url.pathname !== "/mobile" ||
    url.username ||
    url.password ||
    url.searchParams.getAll("code").length > 1 ||
    (url.searchParams.has("code") && !/^\d{6}$/.test(url.searchParams.get("code")))
  ) {
    return res.status(400).json({ error: "QR hanya dapat dibuat untuk halaman ponsel pada server ini." });
  }

  try {
    const dataUrl = await QRCode.toDataURL(text, {
      errorCorrectionLevel: "M",
      margin: 2,
      width: 240,
      color: { dark: "#10231f", light: "#ffffff" }
    });
    res.json({ dataUrl });
  } catch (error) {
    next(error);
  }
});

io.on("connection", (socket) => {
  const ip = clientIp(socket);

  socket.on("pairing:create", (callback) => {
    if (socket.data.pairingCode) leavePairing(socket);
    const activeForIp = [...pairings.values()].filter((pairing) => pairing.computerIp === ip).length;
    if (pairings.size >= 100) {
      ack(callback, { ok: false, error: "Batas 100 sesi pairing aktif telah tercapai." });
      return;
    }
    if (activeForIp >= 5) {
      ack(callback, { ok: false, error: "Batas 5 sesi pairing aktif dari alamat jaringan ini telah tercapai." });
      return;
    }

    const code = createCode(pairings);
    pairings.set(code, {
      code,
      computerId: socket.id,
      computerIp: ip,
      phoneId: null,
      status: "waiting",
      createdAt: Date.now()
    });
    socket.data.pairingCode = code;
    socket.data.pairingRole = "computer";
    ack(callback, { ok: true, code });
  });

  socket.on("pairing:join", (payload, callback) => {
    const code = typeof payload?.code === "string" ? payload.code.trim() : "";
    const socketKey = `socket:${socket.id}`;
    const ipKey = `ip:${ip}`;
    if (joinLimiter.isBlocked(socketKey) || joinLimiter.isBlocked(ipKey)) {
      ack(callback, { ok: false, error: "Terlalu banyak percobaan kode. Akses diblokir sementara, coba lagi dalam satu menit." });
      return;
    }

    let pairing = /^\d{6}$/.test(code) ? pairings.get(code) : null;
    if (pairing && !pairing.phoneId && Date.now() - pairing.createdAt >= PAIRING_TTL_MS) {
      pairings.delete(code);
      const computer = io.sockets.sockets.get(pairing.computerId);
      if (computer) {
        resetSocketPairing(computer);
        computer.emit("pairing:expired");
      }
      pairing = null;
    }
    if (pairing && !io.sockets.sockets.has(pairing.computerId)) {
      pairings.delete(pairing.code);
      pairing = null;
    }
    if (!pairing) {
      const socketBlocked = joinLimiter.recordFailure(socketKey);
      const ipBlocked = joinLimiter.recordFailure(ipKey);
      const blocked = socketBlocked || ipBlocked;
      ack(callback, {
        ok: false,
        error: blocked
          ? "Terlalu banyak percobaan kode. Akses diblokir sementara, coba lagi dalam satu menit."
          : "Kode tidak ditemukan atau sudah kedaluwarsa."
      });
      return;
    }
    if (pairing.computerId === socket.id) {
      ack(callback, { ok: false, error: "Komputer tidak dapat bergabung ke pairing miliknya sendiri." });
      return;
    }
    if (pairing.phoneId && pairing.phoneId !== socket.id) {
      ack(callback, { ok: false, error: "Kode ini sedang digunakan oleh perangkat lain." });
      return;
    }

    if (socket.data.pairingCode && socket.data.pairingCode !== code) leavePairing(socket);
    joinLimiter.reset(socketKey);
    joinLimiter.reset(ipKey);
    pairing.phoneId = socket.id;
    pairing.status = "pending-approval";
    socket.data.pairingCode = code;
    socket.data.pairingRole = "phone";
    socket.join(code);
    sendToConnectedSocket(pairing.computerId, "pairing:request");
    ack(callback, { ok: true, status: "pending-approval" });
  });

  socket.on("pairing:approve", (callback) => {
    const pairing = pairings.get(socket.data.pairingCode);
    if (
      socket.data.pairingRole !== "computer" ||
      pairing?.computerId !== socket.id ||
      pairing.status !== "pending-approval" ||
      !pairing.phoneId
    ) {
      ack(callback, { ok: false, error: "Tidak ada permintaan pairing yang menunggu persetujuan." });
      return;
    }
    const phone = io.sockets.sockets.get(pairing.phoneId);
    if (!phone) {
      pairing.phoneId = null;
      pairing.status = "waiting";
      ack(callback, { ok: false, error: "Ponsel terputus sebelum pairing disetujui." });
      return;
    }
    pairing.status = "connected";
    phone.emit("pairing:approved");
    socket.emit("pairing:phone-joined");
    ack(callback, { ok: true });
  });

  socket.on("pairing:reject", (callback) => {
    const pairing = pairings.get(socket.data.pairingCode);
    if (
      socket.data.pairingRole !== "computer" ||
      pairing?.computerId !== socket.id ||
      pairing.status !== "pending-approval" ||
      !pairing.phoneId
    ) {
      ack(callback, { ok: false, error: "Tidak ada permintaan pairing yang menunggu penolakan." });
      return;
    }
    const phoneId = pairing.phoneId;
    pairing.phoneId = null;
    pairing.status = "waiting";
    const phone = io.sockets.sockets.get(phoneId);
    if (phone) {
      phone.leave(pairing.code);
      resetSocketPairing(phone);
      phone.emit("pairing:rejected");
    }
    ack(callback, { ok: true });
  });

  socket.on("pairing:leave", (callback) => {
    leavePairing(socket);
    ack(callback, { ok: true });
  });

  socket.on("mirror:start", (callback) => {
    const pairing = pairings.get(socket.data.pairingCode);
    if (socket.data.pairingRole === "computer" && pairing?.status === "connected" && pairing.phoneId) {
      const sent = sendToConnectedSocket(pairing.phoneId, "mirror:start");
      ack(callback, sent ? { ok: true } : { ok: false, error: "Ponsel tidak tersambung." });
      return;
    }
    ack(callback, { ok: false, error: "Belum ada ponsel yang disetujui untuk mirroring." });
  });

  socket.on("mirror:stop", (callback) => {
    const pairing = pairings.get(socket.data.pairingCode);
    if (pairing?.status === "connected" && pairing.phoneId) {
      const recipient = socket.data.pairingRole === "computer" ? pairing.phoneId : pairing.computerId;
      const sent = sendToConnectedSocket(recipient, "mirror:stop");
      ack(callback, sent ? { ok: true } : { ok: false, error: "Perangkat tujuan tidak tersambung." });
      return;
    }
    ack(callback, { ok: false, error: "Tidak ada sesi mirroring aktif." });
  });

  socket.on("webrtc:signal", (signal, callback) => {
    const pairing = pairings.get(socket.data.pairingCode);
    if (!pairing || pairing.status !== "connected" || !["computer", "phone"].includes(socket.data.pairingRole)) {
      ack(callback, { ok: false, error: "Pairing belum disetujui." });
      return;
    }
    if (!validateSignal(signal)) {
      ack(callback, { ok: false, error: "Sinyal WebRTC tidak valid atau terlalu besar." });
      return;
    }
    const recipient = socket.data.pairingRole === "computer" ? pairing.phoneId : pairing.computerId;
    if (!recipient || !sendToConnectedSocket(recipient, "webrtc:signal", signal)) {
      ack(callback, { ok: false, error: "Perangkat tujuan tidak tersambung." });
      return;
    }
    ack(callback, { ok: true });
  });

  socket.on("clipboard:share", (text, callback) => {
    const pairing = pairings.get(socket.data.pairingCode);
    if (!pairing || pairing.status !== "connected" || !["computer", "phone"].includes(socket.data.pairingRole)) {
      ack(callback, { ok: false, error: "Pairing belum disetujui." });
      return;
    }
    if (typeof text !== "string" || text.length > 10000) {
      ack(callback, { ok: false, error: "Teks clipboard tidak valid atau melebihi 10.000 karakter." });
      return;
    }
    const recipient = socket.data.pairingRole === "computer" ? pairing.phoneId : pairing.computerId;
    if (!recipient || !sendToConnectedSocket(recipient, "clipboard:received", text)) {
      ack(callback, { ok: false, error: "Perangkat tujuan tidak tersambung." });
      return;
    }
    ack(callback, { ok: true });
  });

  socket.on("disconnect", () => leavePairing(socket));
});

const cleanupTimer = setInterval(() => {
  for (const pairing of expireUnusedPairings(pairings)) {
    const computer = io.sockets.sockets.get(pairing.computerId);
    if (computer) {
      resetSocketPairing(computer);
      computer.emit("pairing:expired");
    }
  }
  joinLimiter.cleanup();
  qrLimiter.cleanup();
}, 15 * 1000);
cleanupTimer.unref();

server.listen(PORT, HOST, () => {
  console.log(`PhoneConnect is running at http://localhost:${PORT} (host: ${HOST})`);
});
