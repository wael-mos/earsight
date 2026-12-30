# Earsight: plan

A Manifest V3 extension that captions any browser tab in real time, with YouTube as the best-supported site. Audio is captured with `tabCapture`, processed in Rust/WASM, and transcribed by Cohere Transcribe or Whisper on the local GPU through WebGPU, all inside a `chrome.offscreen` document.

This file replaces the original blueprint. Where the two differ, this one wins.

## 1. Decisions

| Topic | Decision |
|---|---|
| Scope | Any browser tab that plays audio. Desktop apps and system audio are out: they need a screen-share prompt, which breaks "click Start and watch". |
| Audience | Built for one PC first (Windows 11, RTX 5080). The longer-term goal is captions for deaf and hard-of-hearing people, so readability and honesty about errors are part of the MVP. |
| Captions | Interim and final. Tentative words appear while a phrase is spoken and lock when it ends. Both are in Phase 1: waiting for the end of a phrase put captions up to 8 s behind the speech, which was too slow in real use. |
| GPU engine | ONNX Runtime's WebGPU backend, replacing the WebNN requirement of the original blueprint. It was faster than WebNN in section 2 and needs no browser flag or launch switch. |
| No usable GPU | Hard fail with a clear message in the popup. Whisper never runs on the CPU. |
| Order of work | Benchmark first, then the MVP. |
| Latency target | Under 500 ms from the end of a phrase (after the 400 ms hangover) to the final caption on screen. Interim text: about 0.5-1 s after the words are spoken. |

### Requirements that never bend

- No native binaries, tray apps or native messaging.
- No processing tabs. Capture and inference live in the offscreen document.
- No unbounded buffering. Every chunk is at most 8 s and the inference queue is bounded.
- The captured tab always stays audible, unless the viewer turns on "Keep captioned tabs silent". Then the tab is muted in the browser before the capture, which hears it at full strength all the same (measured in Chrome 159 on 2026-12-30: a peak of 0.5 muted and not muted), and stays muted after a stop, so that no sound breaks out. Only tabs that Earsight muted are unmuted again. The one other exception is protected music whose player cannot run fast: it starts after 9 s of silence. The viewer can turn that off.

## 2. Phase 0 results

### WebNN

Measured on 2026-12-18: RTX 5080 (driver 621.47), Windows 11 build 26300, onnxruntime-web 1.31.1, inside a real offscreen document. The clip is 9.7 s of clean synthetic French speech (33 tokens). These are Chrome 159 figures with both ORT's and Chromium's CPU fallback disabled, one run per row.

| Model (FP16) | WebNN backend | Encoder | Per token | Whole clip | Per token, cached decoder |
|---|---|---|---|---|---|
| **turbo** | **DirectML** | 74 ms | 10 ms | **517 ms** | 5 ms |
| turbo | WebGPU (default) | 128 ms | 23 ms | 1,089 ms | 27 ms |
| small | DirectML | 14 ms | 15 ms | 569 ms | 9 ms |
| small | WebGPU (default) | 22 ms | 54 ms | 2,118 ms | 62 ms |

"Whole clip" is one encoder pass plus the full decode, without mel, VAD or messaging time. Every run produced the exact expected sentence. Helium and Edge 159 gave similar results with Chromium's fallback left enabled; turbo on DirectML took 455-517 ms across all runs.

**Best WebNN option: turbo on DirectML.** It is as fast as small because it has 4 decoder layers instead of 12. Small stays available for lower memory use.

What the runs established:

- **Stock models work.** The split `encoder_model_fp16` and `decoder_model_fp16` files from `onnx-community` run entirely on WebNN once every dimension is pinned. The decoder re-runs a fixed 64-token window per step.
- **500 ms is borderline today.** A cached decoder should bring the clip to about 260 ms. That is an estimate from the per-token time: the stock cached decoder cannot be used as is, because it derives token positions from the cache length. It would need a custom export.
- **DirectML needs a launch switch.** The extension cannot set it: `--webnn-ort-ep-device=DmlExecutionProvider,0x10de,0x2c02` (the last two values identify an NVIDIA RTX 5080). Without it, Chromium picks WebGPU, which keeps up with live audio but takes about 1.1 s on this clip.
- **TensorRT is not available.** Chrome registered no NVIDIA provider, even with its provider blocklist ignored.
- **`deviceType: 'gpu'` is required.** `powerPreference: 'high-performance'` alone ran on the CPU in all three browsers, with no error.
- **Memory is high.** Browser processes peaked at 8-10.5 GB of RAM with turbo and about 5 GB with small, plus about 4.2 GB and 1.8 GB of VRAM on DirectML. The benchmark loads three sessions in turn, so the extension's own peak must be measured in Phase 1.

### WebGPU without WebNN

Measured the same day with ONNX Runtime's own WebGPU backend, in Chrome with no flags or switches. These are full transcriptions of the same clip, median of 10 warm runs:

| Model (FP16) | First token | Per token | Whole clip | Slowest run | First run after loading |
|---|---|---|---|---|---|
| **turbo** | 145 ms | 6 ms | **345 ms** | 460 ms | 871 ms |
| small | 39 ms | 10 ms | 390 ms | 443 ms | 1,059 ms |

Turbo on WebNN with DirectML took 422 ms when rerun minutes later. WebGPU is ahead because it accepts changing tensor shapes, so the stock cached decoder works unmodified. Turbo wrote "venu" where WebNN wrote "venus" (a homophone); the rest of the sentence was identical.

Reproduce with `cd bench && bun install && bun run models && bun run bench`.

### The extension on live audio

Measured on 2026-12-18 with turbo in Chrome 159, one run each of under a minute. "Behind" is the age of the newest audio when interim text was ready.

| Source | Interim text behind: median / 95% / worst | Final after phrase end | Browser RAM | GPU load |
|---|---|---|---|---|
| Twitch talk show (French) | 331 / 615 / 823 ms | 293-543 ms | 7.2 GB | 62% |
| Audiobook MP3 (English) | 216 / 321 / 414 ms | 211-465 ms | 6.6 GB | 52% |

RAM covers the whole test browser, which used about 1.6 GB on Twitch and 0.7 GB on the audio page before the model loaded. GPU load covers the whole PC, video playback included. Both are too high for ordinary computers.

### Reducing memory

Three ways of loading turbo, measured on 68 identical audio slices, three browser launches each. All three produced the same words on every slice.

| Version | Typical time per slice | Browser RAM |
|---|---|---|
| Original: weights copied through WebAssembly memory | 265 ms | 6.2 GB |
| Merged decoder file, weights as external data | 322 ms | 3.9 GB |
| **Two decoder files, weights as external data (used)** | 274 ms | 4.0 GB |

The merged decoder is not used because it was 23% slower.

## 3. Data flow

```text
Browser tab --tabCapture--> OFFSCREEN DOCUMENT (reason: USER_MEDIA)
  source --> tab-sound worklet --> destination        on time, or up to 9 s behind the player for protected music
  source --> AudioWorklet (copy, batch ~32 ms) --port--> DSP/VAD WORKER
    Rust: downmix, high-pass, resample to 16 kHz, bounded buffer, chunker
    Silero VAD on ORT's WASM (CPU) backend, and FireRedVAD for singing that Silero misses
  finished chunk, or a copy of the phrase so far --> queue --> music taken out if it covers the voice --> Cohere or Whisper on WebGPU
  caption --> SERVICE WORKER --tabs.sendMessage--> CONTENT SCRIPT (Shadow DOM overlay)
POPUP <--> service worker / offscreen document (settings, download progress, telemetry)
```

Offscreen documents only get `chrome.runtime`, so captions go through the service worker and settings are sent to the offscreen document by message.

## 4. Components

### Rust crate (`rust-dsp/`)

- Core logic has no browser bindings, so `cargo test` runs natively. `lib.rs` is a thin `wasm-bindgen` layer.
- `resampler.rs`: stereo to mono, 80-100 Hz high-pass, 48 kHz (or the context's real rate) to 16 kHz.
- `chunker.rs`, the segmentation state machine:
  - starts above 0.50 speech probability with 300 ms of pre-roll;
  - ends after 400 ms below 0.35;
  - drops blips under 250 ms;
  - at 8 s, cuts at the quietest pause of 0.16 s within the last 4 s. How quiet that pause is made no difference to the mistakes beside it (1,031 cuts, 2026-12-27), so searching longer would not help. There is no overlap: the remainder starts the next chunk, so words are not transcribed twice.
- `missed_voice.rs`: the rule that lets the second detector step in, see below.
- `separation.rs`: turns 11 s of sound into the separation model's input, and its masks back into the voice.
- `fbank.rs`: Kaldi's log-mel features, checked against `kaldi-native-fbank`. CAM++ and FireRedVAD use them.
- `cohere.rs`: Cohere's log-mel features, checked against Hugging Face's reference output.
- `mel.rs`: Whisper log-mel, 80 bins (small) or 128 bins (turbo), checked against Hugging Face's reference output.
- The sample buffer is a plain bounded buffer. When full it drops the oldest audio and reports it.

### Silero VAD

- Each 512-sample frame is prefixed with the previous frame's last 64 samples (576 in total), and the model state is carried between frames.
- It runs in the DSP worker with its own ORT instance, so it never waits for Whisper. The hard-fail rule does not apply to it: it is meant to run on the CPU.
- When that worker crashes or cannot load, captions stop with a message, and the next start gets a new worker. Sound read ahead has a worker of its own: when only that one crashes, the rest of the sound is captioned live.

### Singing (`missed_voice.rs`, `music-remover.ts`)

- Music hides singing from Silero: it heard 30% of the singing in 24 songs, 6% in English. FireRedVAD's live detector (2 MB, Apache 2.0, `tools/export-missed-voice.py`) hears about 90%, but also hears voices in the pauses of noisy speech. Counting it always made speech captions worse.
- So Silero keeps deciding. FireRedVAD only counts after it has been surer than 0.8 for 1 s while Silero heard nothing, and then for 10 s. Nothing has to tell singing from speaking, which went wrong on speech with music.
- The wait was 2 s until 2026-12-23. 1 s finds short processed vocals, such as vocal chops, but some of what only it finds are samples or spoken bits. Such a phrase (`weak`: the 2 s rule would have heard fewer than 8 frames of it) is shown only when its caption is confident, and gets no live preview. Measured in a test build, wrong words before and after: 21 fast songs 27.5% to 26.2%, 3 songs built on vocal chops 58.6% to 50.2%, 24 Jam-ALT songs 20.5% to 19.8%, speech 5.8% to 5.7% (81 clips) and 7.6% to 7.5% (144 clips).
- The chunker keeps the frames of that wait, so the first line is not cut off.
- Phrases found this way are freed from the music before captioning. `separation-worker.ts` runs `musetric/mel-band-roformer-duality-kara2-student-onnx` (Apache 2.0) on WebGPU, once per phrase, on the 11 s that end with it.
- That model (242 MB) is downloaded and loaded when the first such phrase appears. Until then, and whenever it fails, phrases are captioned with the music. Someone who only watches speech never loads it.
- The resampler cuts into FireRedVAD's two highest bins, so these are copied from the bin below. Without that it misses many lines.

### Choosing the model (`models.ts`, `caption-models.ts`)

- Cohere Transcribe 2 captions the 14 languages it knows and Whisper Turbo all others. Measured 2026-12-19 on 96 new clips, wrong words fell from 8.4% to 4.5%.
- In automatic mode Whisper names the language and Cohere writes the caption, so both are loaded. When the language is unsure, Whisper writes it.
- Both take the audio itself and compute their own features.
- Cohere takes no hint from the previous caption and gives no times, no-speech probability or language.
- After earlier phrases, Cohere sometimes begins with the mark that ends the sentence before. It is taken off.
- Repeated words are a broken caption only when they also come faster than 10 tokens per second. In saved captions, loops ran at 19 to 37 and real repeats, such as "No, no, no, no, no", at 2 to 8. After earlier phrases every repeat gets a second try alone, because some were invented there. Whisper invents them over music too, so there they get "(?)". They are never context for the next phrase, which would repeat them again. On 45 songs this brought back 12 lines and made none worse (24 songs 18.1% to 17.8%, 21 fast ones 25.2% to 25.0%, 2026-12-27). The limit of 8 words per second grows with the speed of the player.
- Only lines that Cohere wrote are improved with the sound after them, see "Better words from the sound after a line".

### Whisper (`whisper-webgpu.ts`)

- The rest of the extension talks to a small transcriber interface (load, transcribe, release), which Cohere shares.

- `onnx-weights.ts` rewrites each model's graph at load time so that its large weights are read from the model file as external data. They no longer stay in WebAssembly memory, which never shrinks.
- Whisper is asked for timestamps although they are not shown. Without them, some passes stop early or answer "Thank you." in the middle of clear speech, always on the same audio. On 225 slices of a clear audiobook this cut short sentences from 32 to 2.
- `token-picker.ts` follows Whisper's own timestamp rules. Above all, a timestamp wins when all timestamps together are likelier than the best word; comparing single tokens let the last word of a phrase repeat.
- As a second safeguard, a pass that suddenly loses most of the text already shown for the phrase is ignored. If it is the final pass, the live text stays and is marked uncertain (`losesWords`).
- Three stock FP16 sessions: encoder, first decoder step, and cached decoder step. Encoder output and key/value caches stay in GPU buffers, and every GPU tensor is disposed after use. The one exception is the encoding of silence, which is kept until the model is released.
- At startup the extension requires a hardware WebGPU adapter with `shader-f16`, and fails with a clear message otherwise.
- When the graphics card is reset, as by its driver or by sleep, onnxruntime stays bound to the lost device, also for models loaded afterwards. So the engine closes itself, and the next start loads the models into a new one. It does the same after any failure of the caption models. The viewer is told only when captions were running.
- When the sound of the tab cannot be closed, the rest of the session ends all the same and the viewer is told, because a session that is left behind would block every later start. A crash or the end of the tab's sound stops only its own session.
- Language, task and special-token IDs, mel bins and layer counts come from the model's own config files. They differ between small and turbo.
- Queue (`phrase-queue.ts`): one job runs at a time and at most one finished chunk waits. A newer finished chunk replaces the waiting one, which is reported as skipped.
- Interim captions: about every 0.4 s the phrase so far is transcribed again from its start. This only uses spare time; a finished chunk cancels it. Very uncertain interim text is not shown. Words that the model itself doubts are shown, all dimmed, because waiting for the end of the phrase would cost seconds.
- `auto` language (`language-lock.ts`): Whisper's certainty, raised to the 8th power, is added up over all phrases. A language is locked once it has 2 points and 60% of all points. The popup shows the result and offers "Detect again".
- Once a language is locked, a phrase is checked every 10 s. Three sure ones in a row (0.8 or more) in a language that the other model writes switch it, for a guest or the next programme of a stream. Between two languages of Cohere nothing has to switch. On saved readings of 24 songs and 225 speech clips it never left a right language, and it found a real change after 14 to 25 s (2026-12-27).
- While none is locked, a language that Cohere does not write is also found from the last 8 phrases of at least 2 s together. It is locked once there are 6 of them, its certainty is 0.2 or more on average, and it was heard with 0.1 or more in at least 4. In songs Whisper is often sure of a wrong language for a phrase or two, and with the 8th power one such phrase outweighs many less certain ones in the right language.
- Measured 2026-12-28: all 8 Hindi songs that had stayed in a wrong language are in Hindi or Urdu from 90 s on, and so are 2 of 3 new Hindi songs. Of 13 Hindi songs in all, 12 are recognised, 3 of them as Urdu, and one stays in English. Still wrong are a Tamil song, written in English, and a Ukrainian one, written mostly in English and partly in Portuguese and Russian. The words of the 24 songs are the same as before, and 21 fast songs and 3 controls never leave the languages of Cohere after 30 s. On 229 recordings of real talk in English, French, Spanish, Arabic and Turkish it changes no language. Joined to long stretches, and as if no language were ever locked, it would not apply once in 1,025 places in the first four, and find Turkish everywhere. In one Hindi song 81% of the captioned words are in its lyrics, 0% before. Another missed its target of 40% with 0%, because its captions are in Urdu letters and the lyrics in Hindi ones. Compared by consonants, 27% of its runs of three words are in the lyrics, against 0% for five other songs.
- When the language is found while sound is read ahead, the lines before it that the other model should have written are written again, oldest first (`rewrite` in `ahead-listener.ts`). Only lines that start at most 30 s before the newest phrase count, and new phrases go first. Each is written alone, without earlier phrases, and nothing is learned from it. If nothing usable comes out, words already sent are replaced by the mark for a gap. A line whose first version was not shown is added if its new one is usable. Over singing that is hard to make out, those words can be invented (seen once in one song, marked as uncertain, 2026-12-28). A line that has begun is not changed. After a pause, a skip or a new language search, the rest stay as they are. A later switch to another language does not start this.
- Hallucination guards, all tunable: no-speech probability, average log-probability, repetition, words per second, and a list of known phantom phrases.
- Over music, Whisper writes lines that nobody sang, such as subtitle credits, in every language and with full confidence. Such a line is about as likely after silence. So Turbo scores its text twice without the hint, after the sound and after one second of silence. If the sound makes it likelier by less than 5 (a sum of log probabilities), the phrase gets one more try without the hint, and if that fails too, nothing is shown. Live words that were the same invented text do not come back.
- Only texts of at most 20 tokens are scored, and only when music covers the voice or the phrase lasts at least 3 s. A short "Thank you" that was really said gains little from its sound too, so without this second sign it would be lost. The price: short invented lines without music stay, and thanks that are really sung over music are left out.
- Measured 2026-12-29 in songs. In 8 that were not used to find the rule, 58 of 64 invented lines are gone, and 1 of 218 other lines is missing. In 9 known ones, 5 of 84 invented lines are still shown. All 14 spoken thanks that were captioned before still are, in 12 endings of talks. 40 clips of Turkish speech have as many wrong words as before, and a sample of 15 songs and 42 speech clips in the languages of Cohere is the same word for word. In the unseen songs a caption takes 58 ms longer (median). Live, in Turkish speech, finished captions come 6 ms later and live words as fast as before
- What comes in place of an invented line is mostly singing, but often misheard, and once it was another invented line. In one Turkish song 29 of 55 words were in its lyrics. Whisper Small does not score its texts, because this was only measured with Turbo.
- The previous chunk's tokens are used as context only when that chunk was confident. A tiny chunk such as "2." keeps the earlier context, because Whisper tends to copy it in place of the next sentence. Over five passes of an 8-minute audiobook, this and the timestamp rules cut word errors from 59 to 11. Joining several previous chunks was worse (35).

### ONNX Runtime packaging

Every GPU-capable build of onnxruntime-web 1.31.1 contains one `new Function` call, which the MV3 content security policy blocks. `tools/csp-safe-ort.ts` replaces it with an equivalent closure and fails the build if the pattern changes. The ORT version is pinned exactly.

### Model cache (`model-cache.ts`)

Downloads stream to OPFS, resume after interruption, are checked against SHA-256, and are renamed only when complete. `bun run e2e` restarts the browser and fails if the model is requested again. Removing the extension deletes the files.

### Extension shell

- Permissions: `tabCapture`, `offscreen`, `storage`, `unlimitedStorage`, `activeTab`, `scripting`; a `commands` shortcut. No host permissions for websites at install: pressing Start grants access to that tab only. Websites are optional host permissions, asked for one site at a time, or all at once with a popup switch (see reading ahead below). The model host is listed only if its downloads require it.
- Offscreen reason is `USER_MEDIA`. `AUDIO_PLAYBACK` closes the document after 30 s of silence.
- The document stays alive between Stop and Start, so models are not recompiled.
- The hot path is driven by audio events, never by timers or `requestAnimationFrame`.
- The stream ID is requested first thing in the popup click or shortcut handler, because Chrome requires a fresh user gesture.
- Service-worker state is kept in `chrome.storage.session`; Chrome stops idle workers after about 30 s.
- Capture is stopped on every exit path, so the tab is never left without its sound, unless the viewer chose silence.
- The content script is injected with `chrome.scripting` on Start and again after a same-site page load. `activeTab` access ends when the tab moves to another site, so the popup then asks for Start again.
- The content script is built as a classic script and the worklet as a separate file.

### Reading the sound ahead

- A page script (`ahead-reader.ts`, in the page's own world, before its scripts) notes the sound a player hands to MediaSource, cuts it into pieces that decode on their own, and the engine captions them up to 30 s before they are heard. Captions are shown 0.5 s before their line, by the browser's own text track timing, also after a pause, a skip or a change of speed.
- Formats in MediaSource: WebM with Opus (YouTube, `webm-sound.ts`), fragmented MP4 with AAC (SoundCloud, hls.js and dash.js players, `mp4-sound.ts`) and MP3 (Deezer, `mp3-sound.ts`). MP3 carries no times of its own, so each part starts at the buffer's `timestampOffset`. A buffer that holds the picture too is left alone. Encrypted sound (Spotify, Apple Music, Netflix) cannot be read, and live streams have only seconds ahead; those keep live captions, about 4 s late.
- Little sound in hand: a phrase is captioned once all of it is there, so with only a few seconds in hand, captions read ahead would come later than live ones. Below 5 s the sound is captioned live, and from 15 s on it is read ahead again. Livestreams get their sound in parts of up to 10 s, so with closer limits they would go back and forth. The first 3 s after a start or a skip do not count, nor does the end of a video. Measured in Chrome on 2026-12-27: three YouTube videos never had less than 14.7 s in hand, a livestream never more than 4.8 s.
- Plain sound files (Audiomack, Bandcamp; MP3 and MP4 with AAC): the page asks the service worker for the file in byte ranges, about two minutes ahead of the player. It reads in order from the start, because an MP3 has no times of its own, and starts over after a skip back to a part it no longer keeps. Sound without a length, such as web radio, stays live. Such files often come from another site without CORS headers, so only the extension can read them, and only with access to every site. The popup switch "Read ahead on every site" asks for that. It is off by default.
- Frames: the scripts run in every frame of YouTube and of allowed sites, because many players sit in one. A frame that loads after Start joins through `frame-starter.ts`. A frame shows only the captions read ahead for its own player; the page around it shows the live ones.
- Which player: the one that plays, or before anything plays, the first one whose sound is known. Every frame chooses for itself, and the engine listens to one of them: the last one that started. A player that only loads cannot take over from one that plays, and a page whose sound was turned down sends it again when its player starts.
- Muted players: many deaf viewers mute a video, so it is captioned on when its sound can be read ahead. That holds only for players the viewer asked for: one that was heard before, the main video at the start, or one started by a click. Previews, adverts and moving covers do not count, and a player that is heard always goes first, also before one that is paused or only loads. When the main video plays muted and cannot be read, a hint says so.
- Players off the page: some sites play from an element that is not in the document, where captions could not find it. The page script moves it into a hidden `<earsight-media>` element.
- YouTube is read ahead from the manifest. Any other site is asked about the first time captions start there, together with the sites of the frames in the page. Once allowed, the page script is registered for them (`registerContentScripts`, world `MAIN`, `document_start`) and works from the next page on. When captions start in a page without it, it is added at once, which the Start click allows for that tab, and reads what the player loads from then on. If the player goes on with sound it loaded before, a hint asks the viewer to reload the page. Asking for all sites at install would bring the browser's "read and change all your data" warning.
- Measured 2026-12-24 on 3 Jam-ALT songs (English, French, Spanish) as fragmented MP4 in an audio element, against the same file played as a plain audio source and captioned live: lines shown before they are sung 149 of 151 against 44 of 152; median 3.2 s early against 3.0 s late; wrong words 9.2% against 9.0%.

### Better words from the sound after a line (`later-sound.ts`, `ahead-listener.ts`)

- A line is cut at a pause or after 8 s, so its last words are often hard to make out without what follows. Sound read ahead has that already. So each line is written at once as before, and later again together with up to 4 s of the phrases after it. The caption is then cut back to the words of the line, by comparing it with the first version.
- First versions always come first. A line gets its better words only while no phrase waits to be written, and a new phrase interrupts that. Only a step of the model that already runs cannot be stopped. Lines that start more than 30 s before the newest phrase have probably begun, and keep their first version.
- A better version is written after the final words of the lines before it, and the lines after it profit from it in turn. Without that, more than half of the gain was lost: 1,364 wrong words instead of 1,300.
- Better words are shown when their line begins. Words on screen never change, and a line that is over does not come back.
- Live captions and protected music are not improved, because the sound after a line does not exist yet when they need it.
- Measured 2026-12-26 on 24 Jam-ALT songs in automatic mode, when every line is improved as late as possible: wrong words 19.9% before (1,423 of 7,167) and 18.1% with better words (1,300). 21 songs got better and 2 worse. On 21 fast songs, with the language given, 26.2% (3,028 of 11,539) and 25.2% (2,903): 17 better, 3 worse. On read speech, 72 clips, 4.9% (449 of 9,081) and 4.8% (437), which could be chance. On real talk, 229 clips with 18,597 words, 12.3% (2,291) and 12.0% (2,225), better by more than chance.
- What it costs, measured 2026-12-27: about 0.8 GB more graphics memory (6.3 instead of 5.5 GB), and after a skip the first line is ready 28 ms later on average, because a step of the model that already runs cannot be stopped. Over five rounds of skips, 26 instead of 25 of 125 lines came late, the extra one by 0.3 s. Live captions are the same word for word and as fast as before.
- Other variants: 8 s of later sound were no better than 4 s, and later sound for the music remover did not help.

### Getting ahead of protected music (`head-start.ts`, `delay-line.ts`, `delayed-captions.ts`)

- Sound protected by DRM cannot be read ahead. The extension already plays the captured tab itself, so it can play it later than it hears it and show the captions first. All tab sound passes the `tab-sound` worklet, which plays it on time unless asked otherwise.
- To get ahead without silence, the page's player runs at 1.5 times the speed until it has gained 9 s, which takes 18 s. The worklet turns its sound back to normal speed, for the speakers and for the recogniser. Full lines come in time from about second 13 after play or a skip; before that they are live.
- Players that write their own speed, as Spotify's does about every 10 s, are held at 1.5 by the page script, which keeps what the page wrote and gives it back afterwards. A pause, muting, a skip, a stop, another page or an update of the extension also gives the player its own speed back.
- A change of speed is heard in the captured sound about 103 ms after it is made. The worklet is told when that is, because it cannot hear it.
- Measured 2026-12-25 on what the extension itself plays, with 35 s of a song, against the original: it starts 0.35 s after play, has no holes, matches at all 71 places compared, and shifts once by 10 ms where the player goes back to normal speed. Tones above 16 kHz are missing until then.
- A player without the page script, or with a speed of its own, is played 9 s late instead, after 9 s of silence.
- It is on unless the viewer turns off "Get ahead of protected music", and only while the player that plays, unmuted, has DRM keys (`mediaKeys`) and no picture. It was off by default at first: captions on Spotify then came live, after the singing, and nothing said why. A hint now explains it when it starts.
- What is played follows the player. A pause holds the sound that is waiting. A skip, or another song before the end of one, empties it; the end of a song does not, so its last 9 s are heard. Leaving the page ends the delay. Other sound that keeps coming for half a second without a gap while the player is paused ends the delay too, so that the tab does not stay silent. Captions wait too, and appear 0.5 s before their sound comes out.
- Why 9 s: measured 2026-12-24 on live captions of 3 Jam-ALT songs (152 lines, 80 captions). A finished caption was ready a median 5.8 s after its singing started, 90% within 8.2 s, the slowest after 9.6 s.

| Delay | Finished lines in time |
|---|---|
| 4 s | 16% |
| 6 s | 39% |
| 8 s | 76% |
| **9 s (used)** | 95% |
| 10 s | 99% |

- Live previews, counted in time when half the words are there, reach 59% at 4 s, 74% at 6 s and 96% at 9 s.
- Protected video stays on time and is captioned live, because its picture would run 9 s ahead of the sound.
- Measured 2026-12-25 on 70 s each of 3 Jam-ALT songs (58 sung lines) in a protected test player: at least 55 lines on screen before they are heard, typically 0.7 s early.
- In the browser test the first line came 4.2 s after play with the switch off. With it on, a line was shown 0.4 s before it is heard once the player was ahead.

### Overlay (`content.ts`)

- A Shadow DOM caption bar placed over the largest visible video. With no video (podcasts, web radio) it sits at the bottom of the page. It can be dragged.
- Fullscreen: the bar is a manual `popover`, which puts it in the browser's top layer. On every `fullscreenchange` it must be hidden and shown again, or the fullscreen element covers it. Tested in Chrome 159 over a fullscreen container, a bare `<video>` and a cross-origin iframe.
- Built with `createElement` and `textContent` only. Some sites, YouTube included, enforce Trusted Types, and model output must never be parsed as HTML.
- Readability settings: text size, text and background colour, background opacity, number of lines and position. Defaults are high-contrast.
- Interim text appears as it is spoken. Words that changed since the last update are dimmed. The bar keeps a fixed width and left-aligned text, so words do not move while a line grows.
- While the video is paused, the words on screen stay, because pausing is how one catches up. Frames tell the page around them what their players do. After the pause, everything has at least a second left.
- A caption that does not fit is shown in pages. It starts at the page the viewer has not read live yet, and the last page never gives way to the next live words unseen. Japanese, Chinese, Thai and other scripts without spaces break between words found by the browser.
- A new colour or dash means another person. Less than a second of speech is only compared with the voices known so far and never becomes a new one, an unknown voice gets the viewer's own text colour, and a new video starts without the old voices. A live caption waits at most 0.6 s to learn who says which part.
- On upright video the text size follows the width. Light text has a dark edge, so that it stays readable without a background. Captions move up while the browser's own controls show, and the page's own caption tracks are hidden while there are captions to take their place.
- A list of what was said, for lines the viewer missed: with times, a search, and saving as text or subtitles. It holds final captions only, at most 5,000, and stays until the page is closed or loaded again, also after a stop. Nothing is stored unless the viewer saves a file.
- A click on a time jumps there, but only in the video that is in the player now. Protected music has no times, because its player runs ahead of what is heard. Live lines of players in frames have none either, because nobody can tell which player said them.
- Live times come from the capture clock and a log of what the player did, not from the latency: a phrase that is cut has ended long before it is captioned, which put its time 1.75 s off (2026-12-30). They were at most 0.30 s off in the test.
- Someone who cannot hear the audio cannot tell when a caption is wrong, so the overlay says so: low-confidence text is marked by more than colour alone, skipped audio leaves a visible marker, and a notice appears when captions fall behind.
- Site adapters are small and optional. YouTube's hides the native captions and keeps the bar above the player controls. Another site gets one only when the generic overlay is not good enough there.

### Popup

Start/Stop, language, model, the switches "Read ahead on every site" and "Get ahead of protected music", appearance, download progress, inference latency, dropped-chunk count, and errors that name the fix.

## 5. Phases

| Phase | Scope | Done when |
|---|---|---|
| 0. Benchmark | `bench/` | Section 2 is filled in from real runs |
| 1. MVP | Fullscreen overlay proof first, then capture and pass-through, Rust DSP/chunker/mel with unit tests, VAD worker, interim and final captions, generic overlay with readability settings, history and uncertain/skipped markers, YouTube adapter, popup, model cache, shortcut | YouTube, Twitch, a podcast page and an embedded player all show correct final captions, fullscreen included where there is a video. Audio never drops out, and the latency target is met or its miss is measured |
| 2. Quality | Hallucination tuning on real DJ sets and concerts | Tuning is checked on a fixed set of music clips |
| 3. Hardening | 2-hour soak test, service-worker restarts, tab close and navigation, extension reload, Chrome/Edge/Helium/Brave | Memory is flat over 2 hours and every exit path leaves the tab audible |
| 4. Public version | Measure speed and choose default models on ordinary GPUs, including integrated ones, sound labels such as [music], testing with deaf and hard-of-hearing people | Those users confirm it helps them. Until then it is not described as an accessibility tool |

## 6. Open risks

- **Other GPUs.** Only an RTX 5080 has been measured. Turbo may be too slow or too large for ordinary laptops.
- **Fullscreen and embedded players.** The top-layer approach works on test pages but has not been tried on real sites yet.
- **Protected sites.** Tab capture does deliver audio from a Widevine-protected test stream in Chrome 159, so copy protection alone should not block Spotify's web player. Checked on Spotify itself with a logged-in account on 2026-12-25: the sound is encrypted, and the player is found and counts as music without a picture, and it holds 1.5 times the speed. Captions there were checked by eye and ear, not measured. Netflix and similar services are untested and not promised.
- **Singing.** About a fifth of the sung words are still wrong or missing (19.8% on 24 Jam-ALT songs in a test build, 2026-12-23; 24 to 27% on fast and mixed-language songs, 2026-12-22), and heavily processed vocals are mostly missed. Melodic speech such as recitation has not been tested.
- **Memory.** ORT holds each model file in memory while building the session, on top of the peaks in section 2.
