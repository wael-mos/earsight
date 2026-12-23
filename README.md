# Earsight: Real-Time Local Subtitles

Captions for any browser tab, made on your own graphics card. Speech and songs are captioned in the language they are in, and the sound never leaves your computer.

- Cohere Transcribe 2 writes the 14 languages it knows, Whisper large-v3 Turbo all others and finds which language is spoken.
- Songs: a second voice detector finds singing that music hides, and a music remover takes the music out before captioning.
- On YouTube, the sound the player has already downloaded is captioned up to 30 s ahead, so lines appear as they are sung. Elsewhere captions follow the sound live, about 4 s late.
- Doubt stays visible: `(?)` marks text that may be wrong, and `[3 s not captioned]` marks a gap.

See [PLAN.md](PLAN.md) for the design, the measurements behind it and the known limits.

## How well it works

Measured on the author's RTX 5080, wrong words in the whole recording:

| Recordings | Wrong words |
|---|---|
| An 8-minute English audiobook clip (`bun run accuracy`) | 1 in 1,194 |
| 81 speech clips in 9 languages, clean, noisy and with music | 5.8% |
| 144 further speech clips | 7.6% |
| 24 songs from Jam-ALT, language found automatically | 20.5% |
| 17 fast rap, pop and mixed-language songs | 24 to 27% |

Heavily processed vocals, such as the vocal chops in Fred again.. songs, are still mostly missed.

## Requirements

- A Chromium browser, version 133 or newer. Chrome and Helium on Windows 11 have been tested.
- A graphics card with WebGPU and 16-bit shader support. Captions never fall back to the processor: without such a card the extension says so and stops.
- About 3.7 GB of space for the models.
- To build: Rust with the `wasm32-unknown-unknown` target, `wasm-pack` and Bun. The browser tests also need Node 24.

## Build

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-pack --locked

cd extension
bun install
bun run build:dsp
bun run build
```

## Install

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Choose **Load unpacked** and select `extension/dist`.
3. Open a tab that plays sound, click the extension and press **Start captions**, or press `Alt+Shift+C`.

The first start downloads the caption models, about 3.4 GB, and the first song adds the music remover, 0.24 GB. Every file is checked against a pinned revision and checksum and kept, so later starts download nothing. Removing the extension deletes them, and so does moving the project folder, because the extension's ID comes from its path. To update, rebuild, press the reload arrow on `chrome://extensions` and refresh the tab.

## Use

- Words appear while they are spoken. Dimmed words may still change.
- Drag the captions to move them. Double-click them to put them back.
- Point at the captions and choose **Earlier captions** to read what you missed.
- The popup sets the spoken language (or finds it), the caption model, text size, colours, the number of lines, and **Mark who is talking**, which starts a new speaker's words with a dash and a colour.

Muting the player also silences what the extension hears. Lower your speakers instead.

## Test

```sh
cd rust-dsp && cargo test
cd extension && bun run check && bun run test

cd bench && bun install && bun run models
cd extension && bun run e2e
cd extension && bun run accuracy cohere fp16 chrome
```

`bun run accuracy` captions an 8-minute English audiobook clip and a short French one. It lists the words it got wrong, the time per caption and the peak memory. `bun run e2e` captions a speech clip through real tab capture, then restarts the browser to check that the models are kept. Both use the models downloaded by `bun run models` and a temporary profile that is deleted afterwards. Test browsers start without a window; `e2e` needs the browser's sound, the other tests run muted. Both use the graphics card heavily.

## Licenses

Earsight's code: see [LICENSE](LICENSE).

Models shipped in `extension/public`: Silero VAD (MIT), FireRedVAD (Apache 2.0), CAM++ from Wespeaker (Apache 2.0) and pyannote segmentation 3.0 (MIT). Models downloaded on first use: Cohere Transcribe 2 (Apache 2.0), Whisper large-v3 Turbo (MIT), Whisper small (Apache 2.0) and the mel-band roformer Kara2 student (Apache 2.0). `extension/fixtures/sun-tzu.mp3` is a public domain LibriVox recording.
