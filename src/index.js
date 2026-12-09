'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys');

const { parseStickerCommand } = require('./parser');
const { processVideoToSticker, processImageToSticker } = require('./media');
const { sendSoundSticker } = require('./sound-sticker');

const AUTH_DIR = process.env.AUTH_DIR
  ? path.resolve(process.env.AUTH_DIR)
  : path.join(__dirname, '..', 'auth_info');
const TMP_DIR = path.join(__dirname, '..', 'tmp');

fs.mkdirSync(TMP_DIR, { recursive: true });

const HELP_TEXT = [
  '*Local WhatsApp Sticker Bot*',
  '',
  'Send a *video* or *image* with caption `!sticker` and optional flags:',
  '• `start=1.5 end=6` — Trim clip (max 10s)',
  '• `text="WAIT WHAT?!"` — Add outlined text overlay',
  '• `crop=center|top|bottom` — Square crop alignment',
  '• `noaudio` (or `mute`) — Remove audio completely',
  '',
  'Example:',
  '`!sticker start=1 end=5 text="NO WAY" crop=center`'
].join('\n');

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch (_) {}
}

function extractMediaAndCaption(msg) {
  const m = msg.message || {};
  if (m.videoMessage) {
    return { kind: 'video', caption: m.videoMessage.caption || '' };
  }
  if (m.imageMessage) {
    return { kind: 'image', caption: m.imageMessage.caption || '' };
  }
  if (m.extendedTextMessage?.text) {
    return { kind: 'text', caption: m.extendedTextMessage.text };
  }
  if (m.conversation) {
    return { kind: 'text', caption: m.conversation };
  }
  return null;
}

let reconnectAttempts = 0;
let connectionState = 'starting';
let latestQrAscii = null;

function startHealthServer() {
  const rawPort = process.env.PORT || '10000';
  const port = Number.parseInt(rawPort, 10);
  if (!Number.isFinite(port) || port <= 0) return null;

  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, whatsapp: connectionState }));
      return;
    }

    if (latestQrAscii) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="15">` +
          `<title>WhatsApp Sticker Bot QR</title></head>` +
          `<body style="background:#111;color:#fff;font-family:system-ui,sans-serif;padding:24px">` +
          `<p>Scan in WhatsApp &rarr; Linked Devices:</p>` +
          `<pre style="font:14px/1 monospace;letter-spacing:0">${latestQrAscii}</pre>` +
          `</body></html>`
      );
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`WhatsApp Sticker Bot status: ${connectionState}\n`);
  });

  server.on('error', (err) => {
    console.error('HTTP health server error:', err.message);
  });

  server.listen(port, '0.0.0.0', () => {
    console.log(`HTTP health server listening on 0.0.0.0:${port}`);
  });
  return server;
}

async function resolveWhatsAppVersion() {
  const waWeb = await fetchLatestWaWebVersion({ timeout: 5000 });
  if (waWeb.isLatest) return waWeb.version;

  const baileys = await fetchLatestBaileysVersion({ timeout: 5000 });
  if (!baileys.isLatest) {
    console.warn('Warning: could not fetch latest WhatsApp Web version; using bundled fallback.');
  }
  return baileys.version;
}

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const version = await resolveWhatsAppVersion();
  const logger = pino({ level: 'silent' });

  const sock = makeWASocket({
    auth: state,
    version,
    logger,
    browser: ['Local Sticker Bot', 'Chrome', '1.0.0']
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (connection) {
      connectionState = connection;
    }
    if (qr) {
      reconnectAttempts = 0;
      connectionState = 'qr';
      qrcode.generate(qr, { small: true }, (ascii) => {
        latestQrAscii = ascii;
        console.log('\nScan this QR code in WhatsApp -> Linked Devices:\n');
        console.log(ascii);
      });
    }
    if (connection === 'open') {
      reconnectAttempts = 0;
      latestQrAscii = null;
      console.log('Connected to WhatsApp! Send a video with caption "!sticker" (even in "Message yourself").');
    }
    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const reason = lastDisconnect?.error?.message || 'unknown';
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      if (!shouldReconnect) {
        latestQrAscii = null;
        console.log('Logged out. Delete auth_info/ to re-pair.');
        return;
      }
      const delayMs = Math.min(3000 * Math.pow(2, reconnectAttempts), 30000);
      reconnectAttempts += 1;
      console.log(`Connection closed (status=${statusCode ?? 'n/a'}, reason=${reason}). Reconnecting in ${Math.round(delayMs / 1000)}s...`);
      setTimeout(() => {
        startBot().catch((err) => {
          console.error('Reconnect error:', err);
        });
      }, delayMs);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (!msg.message) continue;
      const jid = msg.key.remoteJid;
      if (!jid || jid === 'status@broadcast') continue;

      const info = extractMediaAndCaption(msg);
      if (!info) continue;

      const cmd = parseStickerCommand(info.caption);
      if (!cmd) continue;

      if (cmd.type === 'help') {
        await sock.sendMessage(jid, { text: HELP_TEXT }, { quoted: msg });
        continue;
      }

      if (info.kind !== 'video' && info.kind !== 'image') {
        await sock.sendMessage(
          jid,
          { text: 'Please attach a video or image with the `!sticker` caption.' },
          { quoted: msg }
        );
        continue;
      }

      let inputPath = null;
      let stickerPath = null;
      let audioPath = null;

      try {
        const buffer = await downloadMediaMessage(
          msg,
          'buffer',
          {},
          { logger, reuploadRequest: sock.updateMediaMessage }
        );

        const ext = info.kind === 'video' ? 'mp4' : 'jpg';
        inputPath = path.join(TMP_DIR, `in-${Date.now()}.${ext}`);
        fs.writeFileSync(inputPath, buffer);

        const result =
          info.kind === 'video'
            ? await processVideoToSticker(inputPath, TMP_DIR, cmd)
            : await processImageToSticker(inputPath, TMP_DIR, cmd);

        stickerPath = result.stickerPath;
        audioPath = result.audioPath;

        const stickerBuffer = fs.readFileSync(stickerPath);
        if (audioPath) {
          await sendSoundSticker(sock, jid, {
            stickerBuffer,
            audioBuffer: fs.readFileSync(audioPath),
            durationMs: result.audioDurationMs,
            quoted: msg,
            logger
          });
        } else {
          await sock.sendMessage(
            jid,
            { sticker: stickerBuffer },
            { quoted: msg }
          );
        }

        console.log(
          `[OK] Sent ${info.kind} sticker (${result.stickerSizeKB} KB, audio: ${audioPath ? 'yes' : 'no'}) to ${jid}`
        );
      } catch (err) {
        console.error('[ERROR] Sticker generation failed:', err.message);
        await sock.sendMessage(
          jid,
          { text: `Could not create sticker: ${err.message}` },
          { quoted: msg }
        );
      } finally {
        safeUnlink(inputPath);
        safeUnlink(stickerPath);
        safeUnlink(audioPath);
      }
    }
  });
}

startHealthServer();

startBot().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
