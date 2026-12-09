'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

let cachedCapabilities = null;

function execCommand(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 25 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });
}

async function getFfmpegCapabilities() {
  if (cachedCapabilities) return cachedCapabilities;

  const [encodersRes, filtersRes] = await Promise.all([
    execCommand('ffmpeg', ['-hide_banner', '-encoders']),
    execCommand('ffmpeg', ['-hide_banner', '-filters'])
  ]);

  cachedCapabilities = {
    hasLibwebp: /\blibwebp\b/.test(encodersRes.stdout),
    hasDrawtext: /\bdrawtext\b/.test(filtersRes.stdout)
  };
  return cachedCapabilities;
}

function formatMissingWebpError(toolName) {
  return new Error(
    `Your ffmpeg build lacks the libwebp encoder and "${toolName}" was not found. Install WebP tools ("brew install webp") or "ffmpeg-full".`
  );
}

function runFfprobeInfo(inputPath) {
  return new Promise((resolve) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', inputPath],
      (err, stdout) => {
        if (err || !stdout) return resolve({ hasAudio: false, durationSec: null });
        try {
          const parsed = JSON.parse(stdout);
          const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
          const hasAudio = streams.some((s) => s.codec_type === 'audio');
          const duration = Number.parseFloat(parsed.format?.duration);
          resolve({
            hasAudio,
            durationSec: Number.isFinite(duration) && duration > 0 ? duration : null
          });
        } catch (_) {
          resolve({ hasAudio: false, durationSec: null });
        }
      }
    );
  });
}

function runFfprobeDurationMs(inputPath) {
  return new Promise((resolve) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', inputPath],
      (err, stdout) => {
        if (err || !stdout) return resolve(null);
        const seconds = Number.parseFloat(stdout.trim());
        resolve(Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null);
      }
    );
  });
}

function escapeDrawtext(str) {
  return str
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%');
}

function buildVideoFilter(options, fps, hasDrawtext) {
  const cropExpr =
    options.crop === 'top'
      ? "crop='min(iw,ih)':'min(iw,ih)':(iw-ow)/2:0"
      : options.crop === 'bottom'
      ? "crop='min(iw,ih)':'min(iw,ih)':(iw-ow)/2:(ih-oh)"
      : "crop='min(iw,ih)':'min(iw,ih)':(iw-ow)/2:(ih-oh)/2";

  const filters = [
    cropExpr,
    'scale=512:512:flags=lanczos'
  ];

  if (fps) {
    filters.push('setpts=PTS-STARTPTS', `fps=${fps}`);
  }

  if (options.overlayText) {
    if (!hasDrawtext) {
      throw new Error(
        'Text overlay (`text="..."`) is not supported because your ffmpeg lacks the drawtext/libfreetype filter. Omit `text=` or install `ffmpeg-full`.'
      );
    }
    const safeText = escapeDrawtext(options.overlayText);
    filters.push(
      `drawtext=text='${safeText}':fontcolor=white:borderw=4:bordercolor=black:fontsize=44:x=(w-text_w)/2:y=h-text_h-28`
    );
  }

  return filters.join(',');
}

function buildImg2WebpFrameArgs(framePaths, targetMs, fallbackFps) {
  const count = framePaths.length;
  const totalMs = targetMs && targetMs > 0 ? targetMs : Math.round((count * 1000) / fallbackFps);
  const args = [];
  let lastDuration = null;

  for (let i = 0; i < count; i += 1) {
    const rawDuration = Math.round(((i + 1) * totalMs) / count) - Math.round((i * totalMs) / count);
    const frameDurationMs = Math.max(10, rawDuration);
    if (frameDurationMs !== lastDuration) {
      args.push('-d', String(frameDurationMs));
      lastDuration = frameDurationMs;
    }
    args.push(framePaths[i]);
  }
  return args;
}

async function encodeVideoTierWithImg2Webp(
  inputPath,
  outDir,
  options,
  duration,
  tier,
  hasDrawtext,
  stickerPath,
  targetMs
) {
  const framesDir = path.join(outDir, `frames-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(framesDir, { recursive: true });

  try {
    const vf = buildVideoFilter(options, tier.fps, hasDrawtext);
    const seekArgs = options.start > 0 ? ['-ss', options.start.toFixed(3)] : [];
    await execCommand('ffmpeg', [
      '-y',
      ...seekArgs,
      '-i', inputPath,
      '-t', duration.toFixed(3),
      '-an',
      '-vf', vf,
      path.join(framesDir, 'frame_%04d.png')
    ]);

    const framePaths = fs
      .readdirSync(framesDir)
      .filter((f) => f.endsWith('.png'))
      .sort()
      .map((f) => path.join(framesDir, f));

    if (framePaths.length === 0) {
      throw new Error('No video frames could be decoded from the input clip.');
    }

    const frameArgs = buildImg2WebpFrameArgs(framePaths, targetMs, tier.fps);
    try {
      await execCommand('img2webp', [
        '-loop', '0',
        '-lossy',
        '-q', String(tier.quality),
        '-m', '4',
        ...frameArgs,
        '-o', stickerPath
      ]);
    } catch (err) {
      if (err.code === 'ENOENT') throw formatMissingWebpError('img2webp');
      throw err;
    }
  } finally {
    fs.rmSync(framesDir, { recursive: true, force: true });
  }
}

/**
 * Converts an input video to a 512x512 animated WebP sticker
 * (<= 500 KB silent, <= 900 KB with sound) and optionally extracts
 * the matching trimmed OGG/Opus audio track synced to frame 0.
 */
async function processVideoToSticker(inputPath, outDir, options) {
  const [{ hasLibwebp, hasDrawtext }, mediaInfo] = await Promise.all([
    getFfmpegCapabilities(),
    runFfprobeInfo(inputPath)
  ]);

  const requestedDuration = Math.max(0.5, Math.min(10, options.end - options.start));
  const duration =
    mediaInfo.durationSec && mediaInfo.durationSec > options.start + 0.1
      ? Math.min(requestedDuration, Math.max(0.5, mediaInfo.durationSec - options.start))
      : requestedDuration;

  const stickerPath = path.join(outDir, `sticker-${Date.now()}.webp`);
  const audioPath = path.join(outDir, `audio-${Date.now()}.ogg`);
  const seekArgs = options.start > 0 ? ['-ss', options.start.toFixed(3)] : [];

  let extractedAudioPath = null;
  let audioDurationMs = null;
  if (!options.removeAudio && mediaInfo.hasAudio) {
    const fadeOut = Math.max(0, duration - 0.12).toFixed(3);
    await execCommand('ffmpeg', [
      '-y',
      ...seekArgs,
      '-i', inputPath,
      '-t', duration.toFixed(3),
      '-vn',
      '-map', '0:a:0',
      '-af', `aresample=async=1:first_pts=0,afade=t=in:d=0.02,afade=t=out:st=${fadeOut}:d=0.12`,
      '-c:a', 'libopus',
      '-ar', '48000',
      '-ac', '1',
      '-b:a', '64k',
      audioPath
    ]);
    extractedAudioPath = audioPath;
    audioDurationMs = (await runFfprobeDurationMs(audioPath)) || Math.round(duration * 1000);
  }

  // WhatsApp allows ~1 MB for native sound stickers vs 500 KB for silent stickers
  const maxStickerBytes = extractedAudioPath ? 900 * 1024 : 500 * 1024;
  const tiers = [
    { fps: 15, quality: 70 },
    { fps: 12, quality: 55 },
    { fps: 10, quality: 40 }
  ];

  for (const tier of tiers) {
    if (hasLibwebp) {
      const vf = buildVideoFilter(options, tier.fps, hasDrawtext);
      await execCommand('ffmpeg', [
        '-y',
        ...seekArgs,
        '-i', inputPath,
        '-t', duration.toFixed(3),
        '-an',
        '-vf', vf,
        '-vcodec', 'libwebp',
        '-lossless', '0',
        '-compression_level', '6',
        '-q:v', String(tier.quality),
        '-loop', '0',
        '-preset', 'default',
        stickerPath
      ]);
    } else {
      await encodeVideoTierWithImg2Webp(
        inputPath,
        outDir,
        options,
        duration,
        tier,
        hasDrawtext,
        stickerPath,
        audioDurationMs
      );
    }

    const sizeBytes = fs.statSync(stickerPath).size;
    if (sizeBytes <= maxStickerBytes) {
      break;
    }
  }

  return {
    stickerPath,
    audioPath: extractedAudioPath,
    audioDurationMs,
    stickerSizeKB: Math.round(fs.statSync(stickerPath).size / 1024)
  };
}

/**
 * Converts a static image to a 512x512 WebP sticker (< 100 KB).
 */
async function processImageToSticker(inputPath, outDir, options) {
  const { hasLibwebp, hasDrawtext } = await getFfmpegCapabilities();
  const stickerPath = path.join(outDir, `sticker-${Date.now()}.webp`);
  const vf = buildVideoFilter(options, null, hasDrawtext);

  if (hasLibwebp) {
    await execCommand('ffmpeg', [
      '-y',
      '-i', inputPath,
      '-vf', vf,
      '-vcodec', 'libwebp',
      '-lossless', '0',
      '-q:v', '75',
      stickerPath
    ]);
  } else {
    const tempPngPath = path.join(outDir, `frame-${Date.now()}.png`);
    try {
      await execCommand('ffmpeg', [
        '-y',
        '-i', inputPath,
        '-vf', vf,
        '-frames:v', '1',
        tempPngPath
      ]);
      try {
        await execCommand('cwebp', ['-q', '75', tempPngPath, '-o', stickerPath]);
      } catch (err) {
        if (err.code === 'ENOENT') throw formatMissingWebpError('cwebp');
        throw err;
      }
    } finally {
      if (fs.existsSync(tempPngPath)) fs.unlinkSync(tempPngPath);
    }
  }

  return {
    stickerPath,
    audioPath: null,
    stickerSizeKB: Math.round(fs.statSync(stickerPath).size / 1024)
  };
}

module.exports = {
  processVideoToSticker,
  processImageToSticker
};
