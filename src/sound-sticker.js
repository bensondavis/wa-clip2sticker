'use strict';

const { createCipheriv, createHash, createHmac, timingSafeEqual } = require('crypto');
const {
  generateWAMessageFromContent,
  getMediaKeys,
  prepareWAMessageMedia,
  proto
} = require('@whiskeysockets/baileys');

const FIELD_STICKER = 26; // Message.stickerMessage
const FIELD_STICKER_AUDIO = 26; // StickerMessage.<audio> (WhatsApp Sound Sticker extension)
const FIELD_SOUND_WRAPPER = 134; // Message.<FutureProofMessage> (WhatsApp Sound Sticker wrapper)
const FIELD_FUTURE_PROOF_MESSAGE = 1;
const SIDECAR_CHUNK = 64 * 1024;

// Enumerable Symbol survives `{ ...msg }` shallow copies and is ignored by protobufjs.
const SOUND_STICKER_BYTES = Symbol.for('whatsapp-local-sticker-bot.soundStickerWrapper');

let encoderInstalled = false;

function encodeVarint(value) {
  const bytes = [];
  let v = value;
  do {
    let byte = v % 128;
    v = Math.floor(v / 128);
    if (v) byte |= 0x80;
    bytes.push(byte);
  } while (v);
  return Buffer.from(bytes);
}

function encodeLengthField(fieldNumber, payload) {
  return Buffer.concat([
    encodeVarint(fieldNumber * 8 + 2),
    encodeVarint(payload.length),
    payload
  ]);
}

/**
 * Builds the serialized FutureProofMessage payload for top-level Message field 134:
 *   134 (FutureProofMessage) -> 1 (Message) -> 26 (StickerMessage + 26: AudioMessage)
 */
function buildSoundStickerWrapper(stickerMessage, audioMessage) {
  const stickerBytes = Buffer.concat([
    proto.Message.StickerMessage.encode(stickerMessage).finish(),
    encodeLengthField(FIELD_STICKER_AUDIO, proto.Message.AudioMessage.encode(audioMessage).finish())
  ]);
  const innerMessage = encodeLengthField(FIELD_STICKER, stickerBytes);
  return encodeLengthField(FIELD_FUTURE_PROOF_MESSAGE, innerMessage);
}

/**
 * Patches `proto.Message.encode` once so marked messages emit field 134 instead of
 * top-level `stickerMessage`, while keeping `stickerMessage` on the JS object long
 * enough for Baileys to tag the stanza with `mediatype="sticker"`.
 */
function installSoundStickerEncoder() {
  if (encoderInstalled) return;
  const originalEncode = proto.Message.encode;

  proto.Message.encode = function patchedMessageEncode(message, writer) {
    const wrapper = message && message[SOUND_STICKER_BYTES];
    if (!wrapper) {
      return originalEncode.call(proto.Message, message, writer);
    }

    const { stickerMessage: _ignored, ...rest } = message;
    const out = originalEncode.call(proto.Message, rest, writer);
    out.uint32(FIELD_SOUND_WRAPPER * 8 + 2).bytes(wrapper);
    return out;
  };

  encoderInstalled = true;
}

/**
 * Computes the 10-byte-per-64KiB-chunk HMAC-SHA256 `streamingSidecar` required by
 * WhatsApp clients (including iOS) to play embedded sticker audio.
 */
async function createStreamingSidecar(audioBuffer, mediaKey, fileEncSha256) {
  const { iv, cipherKey, macKey } = await getMediaKeys(Buffer.from(mediaKey), 'audio');
  if (!iv || !cipherKey || !macKey) {
    throw new Error('Failed to derive media keys for sticker audio.');
  }

  const cipher = createCipheriv('aes-256-cbc', cipherKey, iv);
  const encrypted = Buffer.concat([cipher.update(audioBuffer), cipher.final()]);
  const mac = createHmac('sha256', macKey).update(iv).update(encrypted).digest().subarray(0, 10);
  const hash = createHash('sha256').update(encrypted).update(mac).digest();

  if (hash.length !== fileEncSha256.length || !timingSafeEqual(hash, Buffer.from(fileEncSha256))) {
    throw new Error('Encrypted sticker audio hash mismatch.');
  }

  const parts = [];
  for (let start = 0; start < encrypted.length; start += SIDECAR_CHUNK) {
    const previous = start === 0 ? iv : encrypted.subarray(start - 16, start);
    const chunk = encrypted.subarray(start, start + SIDECAR_CHUNK);
    parts.push(createHmac('sha256', macKey).update(previous).update(chunk).digest().subarray(0, 10));
  }
  return Buffer.concat(parts);
}

/**
 * Uploads the animated WebP sticker and OGG/Opus audio, then relays a native
 * WhatsApp Sound Sticker message.
 */
async function sendSoundSticker(sock, jid, { stickerBuffer, audioBuffer, durationMs, quoted, logger }) {
  if (!sock.user?.id) {
    throw new Error('WhatsApp socket is not authenticated yet.');
  }

  const seconds = Math.max(1, Math.round((durationMs || 1000) / 1000));
  const uploadOpts = {
    upload: sock.waUploadToServer,
    logger,
    mediaUploadTimeoutMs: 60000
  };

  const [visual, sound] = await Promise.all([
    prepareWAMessageMedia(
      { sticker: stickerBuffer, isAnimated: true, width: 512, height: 512 },
      uploadOpts
    ),
    prepareWAMessageMedia(
      { audio: audioBuffer, mimetype: 'audio/ogg; codecs=opus', seconds },
      uploadOpts
    )
  ]);

  if (!visual.stickerMessage) {
    throw new Error('Failed to upload sticker WebP media.');
  }
  const audioMessage = sound.audioMessage;
  if (!audioMessage?.mediaKey || !audioMessage.fileEncSha256) {
    throw new Error('Failed to upload sticker audio media.');
  }

  audioMessage.streamingSidecar = await createStreamingSidecar(
    audioBuffer,
    audioMessage.mediaKey,
    audioMessage.fileEncSha256
  );
  audioMessage.seconds = seconds;

  const message = generateWAMessageFromContent(jid, visual, {
    userJid: sock.user.id,
    quoted
  });
  const content = message.message;
  if (!content?.stickerMessage || !message.key?.id) {
    throw new Error('Failed to build sound sticker message envelope.');
  }

  content.stickerMessage.isAnimated = true;
  content[SOUND_STICKER_BYTES] = buildSoundStickerWrapper(content.stickerMessage, audioMessage);

  installSoundStickerEncoder();
  await sock.relayMessage(jid, content, { messageId: message.key.id });
  return message.key.id;
}

module.exports = {
  SOUND_STICKER_BYTES,
  buildSoundStickerWrapper,
  installSoundStickerEncoder,
  createStreamingSidecar,
  sendSoundSticker
};
