'use strict';

/**
 * Parses caption commands such as:
 *   !sticker
 *   !sticker start=1.5 end=6 text="WAIT WHAT?!" crop=top noaudio
 *   !sticker mute text='LOL'
 */
function parseStickerCommand(rawText) {
  const text = (rawText || '').trim();
  if (!text) return null;

  const lower = text.toLowerCase();
  if (lower === '!help' || lower === '/help') {
    return { type: 'help' };
  }

  if (!lower.startsWith('!sticker') && !lower.startsWith('/sticker')) {
    return null;
  }

  const argsStr = text.replace(/^[!/]sticker\b/i, '').trim();
  const options = {
    type: 'sticker',
    start: 0,
    end: 5,
    crop: 'center', // 'center' | 'top' | 'bottom'
    overlayText: '',
    removeAudio: false
  };

  if (!argsStr) return options;

  // Extract quoted text="..." or text='...'
  const textMatch = argsStr.match(/text\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+))/i);
  if (textMatch) {
    options.overlayText = (textMatch[1] ?? textMatch[2] ?? textMatch[3] ?? '').trim();
  }

  // Extract start=N and end=N
  const startMatch = argsStr.match(/\bstart\s*=\s*(\d+(?:\.\d+)?)/i);
  if (startMatch) {
    options.start = Math.max(0, parseFloat(startMatch[1]));
  }

  const endMatch = argsStr.match(/\bend\s*=\s*(\d+(?:\.\d+)?)/i);
  if (endMatch) {
    options.end = Math.max(options.start + 0.5, parseFloat(endMatch[1]));
  } else if (startMatch) {
    options.end = options.start + 5;
  }

  // Enforce WhatsApp 10s maximum clip duration
  if (options.end - options.start > 10) {
    options.end = options.start + 10;
  }

  // Extract crop=center|top|bottom
  const cropMatch = argsStr.match(/\bcrop\s*=\s*(center|top|bottom)\b/i);
  if (cropMatch) {
    options.crop = cropMatch[1].toLowerCase();
  }

  // Detect audio removal flags
  if (/\b(noaudio|mute|silent|no-audio)\b/i.test(argsStr)) {
    options.removeAudio = true;
  }

  return options;
}

module.exports = { parseStickerCommand };
