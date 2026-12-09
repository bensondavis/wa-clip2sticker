# Local WhatsApp Sticker Bot

A lightweight, self-hosted Node.js WhatsApp bot (using `@whiskeysockets/baileys` + local `ffmpeg`) that turns videos or images sent in chat into 512×512 WhatsApp stickers with trimming, cropping, text overlays, and optional audio removal.

## Prerequisites

1. **Node.js 18+** (`node -v`)
2. **FFmpeg & FFprobe** installed on your machine (`ffmpeg -version`)
   - macOS: `brew install ffmpeg`
   - Ubuntu/Debian: `sudo apt install ffmpeg`
   - Windows: `winget install Gyan.FFmpeg`

## Quickstart

```bash
npm install
npm start
```

1. A QR code will print in your terminal.
2. Open WhatsApp on your phone → **Settings → Linked Devices → Link a Device** and scan the QR code.
3. Open your **"Message yourself"** chat (or message the bot number from another phone) and send any video with the caption `!sticker`.

## Supported Caption Commands

| Flag | Description | Example |
| :--- | :--- | :--- |
| `!sticker` | Create a 512×512 animated WebP sticker (first 5s) + trimmed audio | `!sticker` |
| `start=N end=N` | Trim video range in seconds (max 10s) | `!sticker start=1.5 end=6` |
| `text="..."` | Burn bold outlined text overlay onto the sticker | `!sticker text="WAIT WHAT?!"` |
| `crop=center\|top\|bottom` | Choose 1:1 square crop alignment | `!sticker crop=top` |
| `noaudio` or `mute` | Remove audio completely (silent sticker only) | `!sticker noaudio` |
| `!help` | Show command list in WhatsApp chat | `!help` |

## Notes

- **Session storage:** Login credentials are saved locally in `auth_info/`. Delete that folder to unlink/re-pair.
- **Audio stickers & Baileys:** By default, the bot sends the 512×512 animated `.webp` sticker (auto-compressed under 500 KB) and, unless `noaudio` is set, replies with the matching trimmed Opus `.ogg` audio clip. Once Baileys merges WhatsApp's November 2026 native sound-sticker protobuf fields, you can attach the audio directly inside the sticker payload in `src/index.js`.
- **Account safety:** Because this uses an unofficial WhatsApp Web client, avoid bulk messaging and consider linking a spare number if you share the bot with others.
