/**
 * Puente de WhatsApp Real (Multi-Device). La conversación de venta está en ventas.js
 * Número oficial del Robot: +51 937 395 986 — Hurios Rally E.I.R.L.
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const pino = require("pino");
const QRCode = require("qrcode");
const { crearAsistente } = require("./ventas");
const { crearEstado, horaLima } = require("./estado");
const { esperaAleatoria, pausar, crearColaPorChat } = require("./ritmo");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  generateMessageIDV2,
} = require("@whiskeysockets/baileys");

const BRIDGE_PORT = parseInt(process.env.WHATSAPP_BRIDGE_PORT || "3001", 10);
const ML_PORT = parseInt(process.env.PORT || "8000", 10);
const BACKEND_URL =
  process.env.BACKEND_API_URL || "https://huriosrally-backend-42j9.onrender.com";

const FRONTEND_URL =
  process.env.FRONTEND_URL || "https://huriosrally-frontend.onrender.com";

const AUTH_DIR = path.join(__dirname, "auth_info_baileys");
const STATE_FILE = path.join(__dirname, "whatsapp_estado.json");
const TOKEN_FILE = path.join(__dirname, "whatsapp_bot_token");

let sock = null;
let connectionState = {
  status: "DISCONNECTED", // DISCONNECTED | CONNECTING | QR_READY | CONNECTED
  qr_data_url: null,
  pairing_code: null,
  connected_phone: null,
  connected_name: null,
  target_phone: "51937395986",
  last_updated: new Date().toISOString(),
  last_error: null,
};

const processedMsgIds = new Set();
const botSentMsgIds = new Set();

function leerArchivo(ruta) {
  try {
    return fs.existsSync(ruta) ? fs.readFileSync(ruta, "utf-8") : null;
  } catch (e) {
    console.error("[WA-Bridge] Error leyendo", path.basename(ruta), e.message);
    return null;
  }
}

// ---------- Estado del bot y su respaldo en el backend ----------
let tokenBot = (leerArchivo(TOKEN_FILE) || "").trim();
let respaldoPendiente = null;
let respaldoLeido = false; // no se sube nada antes de haber leído lo que ya había guardado

const estado = crearEstado({
  leer: () => {
    try {
      return JSON.parse(leerArchivo(STATE_FILE));
    } catch (_) {
      return null;
    }
  },
  escribir: (datos) => {
    try {
      fs.writeFileSync(STATE_FILE, JSON.stringify(datos), "utf-8");
    } catch (e) {
      console.error("[WA-Bridge] Error guardando el estado:", e.message);
    }
    programarRespaldo();
  },
});

function programarRespaldo() {
  if (!tokenBot || !respaldoLeido || respaldoPendiente) return;
  respaldoPendiente = setTimeout(async () => {
    respaldoPendiente = null;
    try {
      await fetch(`${BACKEND_URL}/api/bot/estado`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-Bot-Token": tokenBot },
        body: JSON.stringify(estado.exportar()),
        signal: AbortSignal.timeout(10000),
      });
    } catch (e) {
      console.warn("[WA-Bridge] No se pudo respaldar el estado:", e.message);
    }
  }, 5000);
}

/** Recupera el respaldo (por ejemplo tras redesplegar) y lo une con el estado local. */
async function restaurarRespaldo() {
  if (!tokenBot || respaldoLeido) return;
  try {
    const res = await fetch(`${BACKEND_URL}/api/bot/estado`, {
      headers: { "X-Bot-Token": tokenBot },
      signal: AbortSignal.timeout(10000),
    });
    if (res.status === 200) {
      const remoto = await res.json();
      respaldoLeido = true;
      estado.fusionar(remoto);
    } else if (res.status === 204) {
      respaldoLeido = true;
      programarRespaldo();
    } else if (res.status === 403) {
      tokenBot = ""; // clave antigua: el panel entregará una nueva
    }
  } catch (e) {
    console.warn("[WA-Bridge] No se pudo recuperar el respaldo:", e.message);
    setTimeout(restaurarRespaldo, 60000);
  }
}

function extractMessageText(msg) {
  if (!msg || !msg.message) return "";
  const m = msg.message;
  if (m.imageMessage) {
    return m.imageMessage.caption || "[CAPTURA_DE_PAGO_ENVIADA]";
  }
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.videoMessage?.caption ||
    m.buttonsResponseMessage?.selectedDisplayText ||
    m.listResponseMessage?.title ||
    ""
  ).trim();
}

async function classifyAndBuildReply(textoCliente) {
  // 1. Intentar con el Backend principal
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(`${BACKEND_URL}/api/ml/clasificar`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ texto_cliente: textoCliente, hora_del_dia: Number(horaLima(new Date()).slice(0, 2)) }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json();
      if (data && data.intencion_predicha) {
        return data;
      }
    }
  } catch (err) {
    console.warn(
      "[WA-Bridge] Usando clasificador ML directo:",
      err.message
    );
  }

  // 2. Respaldo directo en el microservicio ML local
  const resLocal = await fetch(`http://127.0.0.1:${ML_PORT}/predict`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ texto_cliente: textoCliente }),
  });
  if (!resLocal.ok) throw new Error(`Servicio ML respondió ${resLocal.status}`);
  const pred = await resLocal.json();

  return { ...pred, timestamp_primer_mensaje: new Date().toLocaleString("es-PE") };
}

const asistente = crearAsistente({
  backendUrl: BACKEND_URL,
  webUrl: FRONTEND_URL,
  clasificar: classifyAndBuildReply,
  estado,
});

const encolar = crearColaPorChat();

/** Muestra "escribiendo..." durante una espera aleatoria y envía la respuesta. */
async function responder(remoteJid, texto) {
  await sock.sendPresenceUpdate("composing", remoteJid).catch(() => {});
  await pausar(esperaAleatoria());
  await sock.sendPresenceUpdate("paused", remoteJid).catch(() => {});
  // El identificador se anota antes de enviar para que el bot no se responda a sí mismo
  const messageId = generateMessageIDV2(sock.user?.id);
  botSentMsgIds.add(messageId);
  await sock.sendMessage(remoteJid, { text: texto }, { messageId });
}

/** Teléfono real del cliente. Los identificadores internos (@lid) no son un número. */
function telefonoDe(key) {
  const jid = [key.senderPn, key.remoteJid].find((j) => j && j.endsWith("@s.whatsapp.net"));
  return jid ? jid.split(":")[0].split("@")[0] : null;
}

function leerCuerpo(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (_) {
        resolve({});
      }
    });
  });
}

async function startWhatsApp(clearSession = false) {
  try {
    if (clearSession && fs.existsSync(AUTH_DIR)) {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    }
    if (!fs.existsSync(AUTH_DIR)) {
      fs.mkdirSync(AUTH_DIR, { recursive: true });
    }

    connectionState.status = "CONNECTING";
    connectionState.last_error = null;
    connectionState.last_updated = new Date().toISOString();

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    let version = [2, 3000, 1015901307];
    try {
      const latest = await fetchLatestBaileysVersion();
      if (latest && latest.version) version = latest.version;
    } catch (_) {}

    sock = makeWASocket({
      version,
      auth: state,
      printQRInTerminal: false,
      logger: pino({ level: "silent" }),
      browser: ["Hurios Rally Bot", "Chrome", "1.0.0"],
      syncFullHistory: false,
      markOnlineOnConnect: false,
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          const dataUrl = await QRCode.toDataURL(qr, {
            margin: 2,
            width: 280,
          });
          connectionState.status = "QR_READY";
          connectionState.qr_data_url = dataUrl;
          connectionState.last_updated = new Date().toISOString();
        } catch (err) {
          console.error("[WA-Bridge] Error generando QR:", err.message);
        }
      }

      if (connection === "open") {
        const meId = sock.user?.id || "";
        const phoneClean = meId.split(":")[0].split("@")[0];
        connectionState.status = "CONNECTED";
        connectionState.qr_data_url = null;
        connectionState.pairing_code = null;
        connectionState.connected_phone = phoneClean || "51937395986";
        connectionState.connected_name =
          sock.user?.name || "Hurios Rally — Atención Automática";
        connectionState.last_updated = new Date().toISOString();
        console.log(
          `[WA-Bridge] WhatsApp conectado exitosamente: +${connectionState.connected_phone}`
        );
      }

      if (connection === "close") {
        const statusCode =
          lastDisconnect?.error?.output?.statusCode ||
          lastDisconnect?.error?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        connectionState.status = "DISCONNECTED";
        connectionState.qr_data_url = null;
        connectionState.connected_phone = null;
        connectionState.last_updated = new Date().toISOString();

        if (statusCode === DisconnectReason.loggedOut) {
          if (fs.existsSync(AUTH_DIR)) {
            fs.rmSync(AUTH_DIR, { recursive: true, force: true });
          }
          setTimeout(() => startWhatsApp(false), 2000);
        } else if (shouldReconnect) {
          setTimeout(() => startWhatsApp(false), 4000);
        }
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if ((type !== "notify" && type !== "append") || !Array.isArray(messages)) return;

      for (const msg of messages) {
        try {
          if (!msg.key || !msg.key.remoteJid) continue;
          const remoteJid = msg.key.remoteJid;

          if (
            remoteJid === "status@broadcast" ||
            remoteJid.endsWith("@g.us") ||
            remoteJid.endsWith("@newsletter")
          ) {
            continue;
          }

          const msgId = msg.key.id;
          if (!msgId || processedMsgIds.has(msgId) || botSentMsgIds.has(msgId)) {
            continue;
          }

          const hasImage = Boolean(msg.message?.imageMessage);
          const text = extractMessageText(msg);
          if (!text || text.length < 1) continue;

          const msgTs = Number(msg.messageTimestamp || 0);
          const nowSec = Math.floor(Date.now() / 1000);
          if (msgTs > 0 && nowSec - msgTs > 180) {
            continue;
          }

          const myPhone = (sock.user?.id || "").split(":")[0].split("@")[0];
          const myLid = (sock.user?.lid || "").split(":")[0].split("@")[0];
          const remoteClean = remoteJid.split(":")[0].split("@")[0];
          const isSelfChat =
            (myPhone && remoteClean === myPhone) ||
            (myLid && remoteClean === myLid);

          const chatId = `${remoteClean}@${remoteJid.split("@")[1]}`;
          // Respuesta escrita por una persona desde el teléfono: el bot se aparta
          if (msg.key.fromMe && !isSelfChat) {
            processedMsgIds.add(msgId);
            estado.mensajeAsesor(chatId, text);
            continue;
          }
          if (type !== "notify") continue;

          processedMsgIds.add(msgId);
          const info = { nombre: msg.pushName || "", telefono: telefonoDe(msg.key) };
          const remitenteNombre = `${info.nombre || "Cliente"} (${info.telefono ? "+" + info.telefono : "número no disponible"})`;

          console.log(
            `[WA-Bridge] Mensaje entrante de WhatsApp (${remitenteNombre}): "${text}"`
          );

          // Sin await: la espera de un chat no retrasa a los demás
          encolar(remoteJid, async () => {
            const respuesta = await asistente.manejar(chatId, info, text, hasImage);
            // null: el chat está en manos de un asesor y el bot no interviene
            if (respuesta) await responder(remoteJid, respuesta);
          });
        } catch (err) {
          console.error(
            "[WA-Bridge] Error procesando mensaje de WhatsApp:",
            err.message
          );
        }
      }
    });
  } catch (err) {
    connectionState.status = "DISCONNECTED";
    connectionState.last_error = err.message;
    console.error("[WA-Bridge] Error iniciando Baileys:", err.message);
  }
}

const server = http.createServer(async (req, res) => {
  res.setHeader("Content-Type", "application/json; charset=utf-8");

  if (req.method === "GET" && req.url === "/status") {
    res.writeHead(200);
    res.end(JSON.stringify(connectionState));
    return;
  }

  if (req.method === "GET" && req.url === "/panel") {
    res.writeHead(200);
    res.end(JSON.stringify({ ...estado.panel(), respaldo: Boolean(tokenBot) }));
    return;
  }

  if (req.method === "POST" && req.url === "/chat") {
    const { id, accion, reactivacion } = await leerCuerpo(req);
    if (!id || !estado.exportar().chats[id]) {
      res.writeHead(404);
      res.end(JSON.stringify({ error: "Chat no encontrado" }));
      return;
    }
    if (reactivacion) estado.definirReactivacion(id, reactivacion);
    if (accion === "pausar") estado.pausar(id, "PANEL");
    if (accion === "reactivar") estado.reactivar(id);
    res.writeHead(200);
    res.end(JSON.stringify(estado.panel()));
    return;
  }

  if (req.method === "POST" && req.url === "/config") {
    try {
      estado.definirConfig(await leerCuerpo(req));
      res.writeHead(200);
      res.end(JSON.stringify(estado.panel()));
    } catch (e) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (req.method === "POST" && req.url === "/token") {
    const { token } = await leerCuerpo(req);
    if (token) {
      tokenBot = String(token);
      fs.writeFileSync(TOKEN_FILE, tokenBot, "utf-8");
      await restaurarRespaldo();
      programarRespaldo();
    }
    res.writeHead(200);
    res.end(JSON.stringify({ respaldo: Boolean(tokenBot) }));
    return;
  }

  if (req.method === "POST" && req.url === "/connect") {
    await startWhatsApp(true);
    res.writeHead(200);
    res.end(JSON.stringify(connectionState));
    return;
  }

  if (req.method === "POST" && req.url.startsWith("/pair-code")) {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const parsed = body ? JSON.parse(body) : {};
        const rawPhone = String(parsed.phone || "51937395986").replace(
          /\D/g,
          ""
        );
        const phone = rawPhone.length === 9 ? `51${rawPhone}` : rawPhone;
        if (!sock || connectionState.status === "CONNECTED") {
          await startWhatsApp(true);
          await new Promise((r) => setTimeout(r, 2500));
        }
        const code = await sock.requestPairingCode(phone);
        connectionState.pairing_code = code;
        connectionState.target_phone = phone;
        connectionState.last_updated = new Date().toISOString();
        res.writeHead(200);
        res.end(JSON.stringify({ pairing_code: code, phone }));
      } catch (err) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  if (req.method === "POST" && req.url === "/logout") {
    try {
      if (sock) {
        await sock.logout().catch(() => {});
      }
    } catch (_) {}
    if (fs.existsSync(AUTH_DIR)) {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    }
    connectionState.status = "DISCONNECTED";
    connectionState.qr_data_url = null;
    connectionState.pairing_code = null;
    connectionState.connected_phone = null;
    setTimeout(() => startWhatsApp(false), 1000);
    res.writeHead(200);
    res.end(JSON.stringify(connectionState));
    return;
  }

  res.writeHead(404);
  res.end(JSON.stringify({ error: "Not found" }));
});

server.listen(BRIDGE_PORT, "127.0.0.1", () => {
  console.log(
    `[WA-Bridge] Escuchando en http://127.0.0.1:${BRIDGE_PORT} (Target: +51 937 395 986)`
  );
  restaurarRespaldo().finally(() => startWhatsApp(false));
});
