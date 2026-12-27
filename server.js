/**
 * Steam Idle Bot — Web UI Server
 * Express + steam-user
 *
 * Kullanım:
 *   node server.js
 *   Tarayıcıda: http://localhost:3000
 */

const express = require("express");
const SteamUser = require("steam-user");
const path = require("path");
const readline = require("readline");

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// ── State ──────────────────────────────────────────────────────────
let client = null;
let guardCallback = null;      // Steam Guard kodu beklenirken dolan callback
let state = {
  status: "offline",        // offline | logging_in | online | error | guard_required
  steamId: null,
  username: null,
  persona: "Invisible",
  games: [],                // [{ appId: 730, name: "CS2" }, ...]
  error: null,
  guardType: null,           // "email" | "2fa" | null
};

// Varsayılan oyun listesi
let savedGames = [
  { appId: 730, name: "Counter-Strike 2" },
  { appId: 252490, name: "Rust" },
];

// ── API Routes ─────────────────────────────────────────────────────

// Durum bilgisi
app.get("/api/status", (req, res) => {
  res.json(state);
});

// Kayıtlı oyun listesi
app.get("/api/games", (req, res) => {
  res.json(savedGames);
});

// Oyun ekle
app.post("/api/games", (req, res) => {
  const { appId, name } = req.body;
  if (appId === undefined || appId === null || appId === "") {
    return res.status(400).json({ error: "appId gerekli" });
  }
  if (typeof appId !== "number" && typeof appId !== "string") {
    return res.status(400).json({ error: "appId sayı olmalı" });
  }

  // parseInt("730abc") -> 730 olduğu için Number + tam sayı kontrolü kullanıyoruz
  const id = Number(appId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    return res.status(400).json({ error: "appId pozitif bir tam sayı olmalı" });
  }

  if (savedGames.find((g) => g.appId === id)) {
    return res.status(409).json({ error: "Bu oyun zaten listede" });
  }

  const cleanName =
    typeof name === "string" && name.trim() ? name.trim().slice(0, 120) : `App ${id}`;

  savedGames.push({ appId: id, name: cleanName });

  // Eğer online isek oyun listesini güncelle
  if (state.status === "online" && client) {
    const ids = savedGames.map((g) => g.appId);
    client.gamesPlayed(ids);
    state.games = [...savedGames];
  }

  res.json({ success: true, games: savedGames });
});

// Oyun sil
app.delete("/api/games/:appId", (req, res) => {
  const id = Number(req.params.appId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    return res.status(400).json({ error: "Geçersiz appId" });
  }

  const before = savedGames.length;
  savedGames = savedGames.filter((g) => g.appId !== id);
  if (savedGames.length === before) {
    return res.status(404).json({ error: "Bu oyun listede değil" });
  }

  if (state.status === "online" && client) {
    const ids = savedGames.map((g) => g.appId);
    client.gamesPlayed(ids);
    state.games = [...savedGames];
  }

  res.json({ success: true, games: savedGames });
});

// Giriş yap
app.post("/api/login", (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({ error: "Kullanıcı adı ve şifre gerekli" });
  }

  // Zaten bağlıysa önce çık. Referansı önce bırakıyoruz ki eski client'ın
  // geç gelen error/disconnected olayları yeni oturumun durumunu bozmasın.
  if (client) {
    const old = client;
    client = null;
    try { old.logOff(); } catch (e) {}
  }
  guardCallback = null;

  const c = new SteamUser({ autoRelogin: true });
  client = c;

  state = {
    ...state,
    status: "logging_in",
    error: null,
    username: username,
    steamId: null,
    guardType: null,
    guardDomain: null,
    games: [],
  };

  // Steam Guard
  c.on("steamGuard", (domain, callback) => {
    if (client !== c) return; // eski oturum
    state.status = "guard_required";
    state.guardType = domain ? "email" : "2fa";
    state.guardDomain = domain || null;

    // Guard kodunu bekle
    guardCallback = callback;
  });

  // Başarılı giriş
  c.on("loggedOn", () => {
    if (client !== c) return; // eski oturum
    state.status = "online";
    state.steamId = c.steamID?.toString();
    state.error = null;
    state.games = [...savedGames];

    c.setPersona(SteamUser.EPersonaState.Invisible);
    const ids = savedGames.map((g) => g.appId);
    c.gamesPlayed(ids);

    console.log(`[STEAM] Giriş başarılı — ${state.steamId}`);
    console.log(`[STEAM] Idle oyunlar: ${ids.join(", ")}`);
  });

  // Hata
  c.on("error", (err) => {
    if (client !== c) return; // eski oturum
    console.error("[STEAM] Hata:", err.message);
    state.status = "error";
    state.games = [];
    guardCallback = null;

    switch (err.eresult) {
      case SteamUser.EResult.InvalidPassword:
        state.error = "Şifre hatalı!";
        break;
      case SteamUser.EResult.AccountLogonDenied:
        state.error = "Steam Guard doğrulaması reddedildi.";
        break;
      case SteamUser.EResult.RateLimitExceeded:
        state.error = "Çok fazla deneme — lütfen biraz bekleyin.";
        break;
      default:
        state.error = `Steam hatası: ${err.message} (EResult: ${err.eresult})`;
    }
  });

  // Bağlantı kopma
  c.on("disconnected", (eresult, msg) => {
    if (client !== c) return; // eski oturum
    console.warn(`[STEAM] Bağlantı kesildi (${eresult}): ${msg ?? "?"}`);
    guardCallback = null;
    if (state.status !== "error") {
      state.status = "offline";
      state.games = [];
    }
  });

  // Giriş
  c.logOn({ accountName: username, password });
  res.json({ success: true, status: "logging_in" });
});

// Steam Guard kodu gönder
app.post("/api/guard", (req, res) => {
  const { code } = req.body;
  if (!code) return res.status(400).json({ error: "Kod gerekli" });
  if (typeof code !== "string") return res.status(400).json({ error: "Kod metin olmalı" });

  if (!guardCallback) {
    return res.status(400).json({ error: "Guard callback bulunamadı" });
  }

  const callback = guardCallback;
  guardCallback = null;
  state.status = "logging_in";
  callback(code.trim());
  res.json({ success: true });
});

// Çıkış yap
app.post("/api/logout", (req, res) => {
  if (client) {
    const old = client;
    client = null;
    try { old.logOff(); } catch (e) {}
  }
  guardCallback = null;
  state = {
    status: "offline",
    steamId: null,
    username: null,
    persona: "Invisible",
    games: [],
    error: null,
    guardType: null,
    guardDomain: null,
  };
  res.json({ success: true });
});

// ── Sunucu başlat ──────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`\n  ╔══════════════════════════════════════╗`);
  console.log(`  ║   Steam Idle Bot — Web UI            ║`);
  console.log(`  ║   http://localhost:${PORT}              ║`);
  console.log(`  ╚══════════════════════════════════════╝\n`);
});

// Graceful shutdown
process.on("SIGINT", () => {
  console.log("\nKapatılıyor...");
  if (client) client.logOff();
  process.exit(0);
});
