# Earsight

**Live captions for anything that plays in your browser, speech and songs, made on your own graphics card.**

Earsight is a free, open-source extension for Chrome and other Chromium browsers. It writes down what is said or sung in a tab, in the original language. The sound never leaves your computer, and there is no account and no subscription.

![Earsight captions a conversation, marking a word it is unsure of, and then a song](docs/demo.webp)

<sub>Real captions, recorded in real time on an RTX 5080 and shown without sound. Excerpts from <i>Sintel</i>, © copyright Blender Foundation | <a href="https://durian.blender.org">durian.blender.org</a>, <a href="https://creativecommons.org/licenses/by/3.0/">CC BY 3.0</a>.</sub>

It is made for two things:

- **Following what you cannot hear.** Earsight is built with deaf and hard-of-hearing people in mind, for the videos, streams and podcasts that come without captions. It shows its doubts, because you may have no way to check the sound: `(?)` marks text that may be wrong, and `[3 s not captioned]` marks a gap. It can caption a tab while keeping it silent, and lists what was said, to search, save or read again.
- **Singing along.** Most captions give up when the music starts. Earsight finds the voice under the music, takes the music out and captions the words. On YouTube and some other music sites, the lines appear just before they are sung.

Earsight has not been tested with deaf and hard-of-hearing people yet, so please do not rely on it for anything important. If you are deaf or hard of hearing, [your feedback](https://github.com/wael-mos/earsight/issues) is what the project needs most.

## What you need

- **A strong graphics card**, with WebGPU and 16-bit shader support. Only an RTX 5080 has been measured so far, so reports from other cards are welcome. Without a suitable card, Earsight says so and stops.
- **Chrome or another Chromium browser**, version 140 or newer. Chrome and Helium on Windows 11 have been tested.
- **About 3.7 GB of disk space** for the caption models, which are downloaded once.

## Install

1. Download the zip from the [latest release](https://github.com/wael-mos/earsight/releases/latest) and unzip it into a folder you will keep.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Choose **Load unpacked** and select the `earsight` folder from the zip.
4. Open a tab that plays sound, click the extension and press **Start captions**, or press `Alt+Shift+C`.

The first start downloads the caption models, about 3.4 GB, and the first song adds the music remover, 0.24 GB. Every file is checked against a pinned checksum and kept, so later starts download nothing.

To update, replace the files in the same `earsight` folder, press the reload arrow on `chrome://extensions` and refresh the tab. Moving the folder or removing the extension deletes the settings and the downloaded models.

## Use

- Words appear while they are spoken. Dimmed words may still change.
- Drag the captions to move them. Double-click them to put them back.
- Point at the captions and choose **Earlier captions** to read what you missed. You can search it, click a time to jump there, and save it as text or subtitles. After you stop, **Read what was said** in the popup opens the same list. It is gone once the page is closed or loaded again.
- The popup sets the spoken language (or finds it), the caption model, text size, colours and the number of lines.
- **Mark who is talking** starts a new speaker's words with a dash and a colour. It can still take one person for two.

You can mute a video that Earsight reads ahead, and its captions go on. Elsewhere, muting the player also silences what Earsight hears, so turn on **Keep captioned tabs silent** in the popup instead and leave the player's sound on.

### When the captions appear

| Where | Timing |
|---|---|
| YouTube | Just before the words are heard |
| Other sites you allow, when their player can be read ahead | Just before the words are heard |
| Protected music, such as Spotify's | About 15 s after play or a skip, just before the words are heard. Until then as below |
| Everything else, including live streams | About 4 s after the words |

The first time you start captions on another site, Chrome asks whether Earsight may read it. If a song was already playing when you started captions, that song is captioned live. Reload the page, or wait for the next song.

Three switches in the popup:

- **Keep captioned tabs silent**, off at first, gives you captions without any sound, on every site. The tab stays muted after you stop, so nothing suddenly gets loud. Turn the switch off to hear it again.
- **Read ahead on every site**, off at first, allows all sites at once. Sites that play plain sound files, such as Audiomack and Bandcamp, need it.
- **Get ahead of protected music**, on at first, is for copy-protected music, as on Spotify, which cannot be read ahead. The site's player runs one and a half times as fast for 18 s after play and after each skip, and Earsight plays its sound to you at normal speed. After that it is 9 s ahead of what you hear, and captions come before the singing. The progress bar on the site is ahead too. Protected video, as on Netflix, stays on time and is captioned live.

## How well it works

Wrong words in the whole recording, measured on an RTX 5080:

| Recordings | Wrong words |
|---|---|
| An 8-minute English audiobook clip | 1 in 1,194 |
| 81 speech clips in 9 languages, clean, noisy and with music | 5.7% |
| 144 further speech clips | 7.5% |
| 64 clips of an English talk show, with applause and laughter | 4% |
| 120 short pieces of broadcasts in Spanish, Turkish and French | 12 to 18% |
| 40 more in Arabic | 38% |
| 5 meetings recorded with one microphone in the room, where people talk over each other | 25% |
| 24 songs from Jam-ALT, language found automatically | 17.8% read ahead, 19.9% live |
| 21 fast rap, pop and mixed-language songs | 25.0% read ahead, 26.2% live |

The speech clips were measured in a test build on 2026-12-23, everything from the talk show on down on 2026-12-26 and 27. The pieces of broadcasts begin and end in the middle of sentences, so their numbers are too high.

So clear speech is close to exact. When people talk over each other, much of what the second one says is missing. In songs about one word in five is still wrong or missing. Heavily processed vocals, such as the vocal chops in Fred again.. songs, are mostly missed.

## Privacy

The sound is turned into text on your own computer and is never recorded or sent anywhere. There is no account, no tracking and no advertising. The only thing Earsight downloads for itself is its caption models, from Hugging Face. [PRIVACY.md](PRIVACY.md) has the details and explains each permission.

## Help test it

The two reports that help most:

- **From another graphics card:** which one, whether captions start, and how far they are behind the voice.
- **From people who are deaf or hard of hearing:** what is hard to read, what is missing, and whether you would use it.

[Open an issue](https://github.com/wael-mos/earsight/issues), with a link and the time in the video if something looked wrong.

## How it works

- Cohere Transcribe 2 writes the 14 languages it knows. Whisper large-v3 Turbo writes all others and finds which language is spoken. Both run in the browser through ONNX Runtime on WebGPU.
- A second voice detector finds singing that music hides, and a music remover takes the music out before captioning.
- Where a player has already downloaded the sound, Earsight captions it up to 30 s ahead.
- The audio processing is written in Rust and compiled to WebAssembly.

See [PLAN.md](PLAN.md) for the design, the measurements behind it and the known limits.

## Build it yourself

You need Rust, `wasm-pack` and Bun. The browser tests also need Node 24.

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-pack --locked

cd extension
bun install
bun run build:dsp
bun run build
```

Then load `extension/dist` as in [Install](#install).

### Test

```sh
cd rust-dsp && cargo test
cd extension && bun run check && bun run test

cd bench && bun install && bun run models
cd extension && bun run e2e
cd extension && bun run accuracy cohere fp16 chrome
```

`bun run accuracy` captions an 8-minute English audiobook clip and a short French one. It lists the words it got wrong, the time per caption and the peak memory. `bun run e2e` captions a speech clip through real tab capture, then restarts the browser to check that the models are kept. It also checks captions read ahead and the delay for protected sound. Both use the models downloaded by `bun run models` and a temporary profile that is deleted afterwards. Test browsers start without a window; `e2e` needs the browser's sound, the other tests run muted. Both use the graphics card heavily.

## Licenses

Earsight's code: MIT, see [LICENSE](LICENSE).

Models shipped in `extension/public`: Silero VAD (MIT), FireRedVAD (Apache 2.0), CAM++ from Wespeaker (Apache 2.0) and pyannote segmentation 3.0 (MIT). Models downloaded on first use: Cohere Transcribe 2 (Apache 2.0), Whisper large-v3 Turbo (MIT), Whisper small (Apache 2.0) and the mel-band roformer Kara2 student (Apache 2.0). Their license texts, and those of the libraries in the build, are in [THIRD-PARTY-LICENSES.txt](extension/public/THIRD-PARTY-LICENSES.txt). `extension/fixtures/sun-tzu.mp3` is a public domain LibriVox recording.
