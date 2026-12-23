pub mod chunker;
pub mod cohere;
pub mod fbank;
pub mod mel;
pub mod missed_voice;
pub mod resampler;
pub mod separation;
pub mod voice;

use std::collections::VecDeque;

use wasm_bindgen::prelude::*;

use chunker::{CUT_SEARCH_FRAMES, Chunk, Chunker, FRAME_SAMPLES};
use fbank::{BINS, Fbank, HOP};
use resampler::{OUTPUT_RATE, SpeechResampler};

/// Silero expects each frame to start with the end of the previous one.
const VAD_CONTEXT: usize = 64;
const MAX_PENDING_SAMPLES: usize = 15 * OUTPUT_RATE;
/// The resampler cuts into the detector's highest bins, which makes it miss most of the singing.
const CUT_BINS: usize = 2;
/// A chunk cut at the length cap ends up to this much before the newest frame.
const RECENT_SAMPLES: usize = separation::SAMPLES + CUT_SEARCH_FRAMES * FRAME_SAMPLES;

/// A piece of speech ready for transcription.
#[wasm_bindgen]
pub struct SpeechChunk {
    chunk: Chunk,
    with_music: Option<Vec<f32>>,
}

#[wasm_bindgen]
impl SpeechChunk {
    #[wasm_bindgen(getter)]
    pub fn start_seconds(&self) -> f64 {
        self.chunk.start as f64 / OUTPUT_RATE as f64
    }

    #[wasm_bindgen(getter)]
    pub fn duration_seconds(&self) -> f64 {
        self.chunk.samples.len() as f64 / OUTPUT_RATE as f64
    }

    #[wasm_bindgen(getter)]
    pub fn capped(&self) -> bool {
        self.chunk.capped
    }

    /// Only the shorter wait for the second detector made this a phrase, so its caption is shown only when sure.
    #[wasm_bindgen(getter)]
    pub fn weak(&self) -> bool {
        self.chunk.weak
    }

    /// The audio itself, 16 kHz mono.
    pub fn samples(&self) -> Vec<f32> {
        self.chunk.samples.clone()
    }

    /// The sound up to the end of the chunk, when music covers the voice and has to be removed first.
    pub fn with_music(&self) -> Option<Vec<f32>> {
        self.with_music.clone()
    }
}

/// Whisper's input features for 16 kHz audio, laid out as `[mel_bins, 3000]`.
#[wasm_bindgen]
pub fn whisper_features(samples: &[f32], mel_bins: usize) -> Vec<f32> {
    mel::log_mel(samples, mel_bins)
}

/// Cohere Transcribe's input features for 16 kHz audio, laid out as `[frames, 128]`.
#[wasm_bindgen]
pub fn cohere_features(samples: &[f32]) -> Vec<f32> {
    cohere::cohere_features(samples)
}

/// The voice model's input features for 16 kHz audio, laid out as `[frames, 80]`.
#[wasm_bindgen]
pub fn voice_features(samples: &[f32]) -> Vec<f32> {
    voice::voice_features(samples)
}

/// How many samples `MixedSound` takes.
#[wasm_bindgen]
pub fn separation_samples() -> usize {
    separation::SAMPLES
}

/// Sound with music over the voice, on its way through the separation model.
#[wasm_bindgen]
pub struct MixedSound(separation::MixedSound);

#[wasm_bindgen]
impl MixedSound {
    #[wasm_bindgen(constructor)]
    pub fn new(samples: &[f32]) -> MixedSound {
        Self(separation::MixedSound::new(samples))
    }

    pub fn model_input(&self) -> Vec<f32> {
        self.0.model_input()
    }

    /// The last `length` samples of the voice, 16 kHz mono.
    pub fn voice(&self, masks: &[f32], length: usize) -> Vec<f32> {
        self.0.voice(masks, length)
    }
}

/// Captured audio in, speech chunks out. The caller scores each frame with both detectors in between:
/// `process_audio`, then `pop_vad_frame`, `voice_frames` and `update_vad` in turn until no frame is left.
#[wasm_bindgen]
pub struct AudioPipeline {
    resampler: SpeechResampler,
    pending: VecDeque<f32>,
    position: u64,
    dropped: u64,
    context: Vec<f32>,
    scoring: Option<(Vec<f32>, u64)>,
    fbank: Fbank,
    unframed: Vec<f32>,
    recent: VecDeque<f32>,
    recent_end: u64,
    chunker: Chunker,
}

#[wasm_bindgen]
impl AudioPipeline {
    #[wasm_bindgen(constructor)]
    pub fn new(input_sample_rate: usize) -> Result<AudioPipeline, JsError> {
        Ok(Self {
            resampler: SpeechResampler::new(input_sample_rate)?,
            pending: VecDeque::with_capacity(MAX_PENDING_SAMPLES),
            position: 0,
            dropped: 0,
            context: vec![0.0; VAD_CONTEXT],
            scoring: None,
            fbank: Fbank::default(),
            unframed: Vec::new(),
            recent: VecDeque::with_capacity(RECENT_SAMPLES + FRAME_SAMPLES),
            recent_end: 0,
            chunker: Chunker::default(),
        })
    }

    /// Returns how many frames are ready for scoring.
    pub fn process_audio(&mut self, left: &[f32], right: &[f32]) -> Result<usize, JsError> {
        let pending = &mut self.pending;
        self.resampler
            .process(left, right, |samples| pending.extend(samples))?;
        let excess = self.pending.len().saturating_sub(MAX_PENDING_SAMPLES);
        self.pending.drain(..excess);
        self.position += excess as u64;
        self.dropped += excess as u64;
        Ok(self.pending.len() / FRAME_SAMPLES)
    }

    /// The next frame in Silero's input format: 64 samples of context, then 512 new samples.
    pub fn pop_vad_frame(&mut self) -> Option<Vec<f32>> {
        if self.pending.len() < FRAME_SAMPLES {
            return None;
        }
        let frame: Vec<f32> = self.pending.drain(..FRAME_SAMPLES).collect();
        let mut input = std::mem::take(&mut self.context);
        input.extend_from_slice(&frame);
        self.context = frame[FRAME_SAMPLES - VAD_CONTEXT..].to_vec();
        self.unframed.extend_from_slice(&frame);
        self.recent.extend(&frame);
        let old = self.recent.len().saturating_sub(RECENT_SAMPLES);
        self.recent.drain(..old);
        self.scoring = Some((frame, self.position));
        self.position += FRAME_SAMPLES as u64;
        self.recent_end = self.position;
        Some(input)
    }

    /// The second detector's input for the last popped frame, laid out as `[frames, 80]`.
    pub fn voice_frames(&mut self) -> Vec<f32> {
        let mut features = self.fbank.features(&self.unframed);
        self.unframed.drain(..features.len() / BINS * HOP);
        for frame in features.as_chunks_mut::<BINS>().0 {
            let complete = frame[BINS - 1 - CUT_BINS];
            frame[BINS - CUT_BINS..].fill(complete);
        }
        features
    }

    /// Takes what both detectors say about the last popped frame.
    pub fn update_vad(
        &mut self,
        speech_probability: f32,
        voice_probability: f32,
    ) -> Option<SpeechChunk> {
        let (frame, start) = self.scoring.take()?;
        self.chunker
            .push(frame, start, speech_probability, voice_probability)
            .map(|chunk| self.ready(chunk))
    }

    /// A copy of the phrase being spoken right now, for live captions.
    pub fn phrase_in_progress(&self) -> Option<SpeechChunk> {
        self.chunker.in_progress().map(|chunk| self.ready(chunk))
    }

    /// Ends any phrase in progress, for when capture stops.
    pub fn flush(&mut self) -> Option<SpeechChunk> {
        self.chunker.flush().map(|chunk| self.ready(chunk))
    }

    /// Seconds of audio discarded because scoring fell behind.
    #[wasm_bindgen(getter)]
    pub fn dropped_seconds(&self) -> f64 {
        self.dropped as f64 / OUTPUT_RATE as f64
    }
}

impl AudioPipeline {
    fn ready(&self, chunk: Chunk) -> SpeechChunk {
        let with_music = chunk.covered.then(|| {
            let later = (self.recent_end - chunk.end()) as usize;
            let end = self.recent.len().saturating_sub(later);
            let start = end.saturating_sub(separation::SAMPLES);
            let mut sound = vec![0.0; separation::SAMPLES - (end - start)];
            sound.extend(self.recent.range(start..end));
            sound
        });
        SpeechChunk { chunk, with_music }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pipeline() -> AudioPipeline {
        AudioPipeline::new(48_000).unwrap_or_else(|_| panic!("48 kHz is supported"))
    }

    #[test]
    fn vad_frames_carry_context_from_the_previous_frame() {
        let mut pipeline = pipeline();
        let noise: Vec<f32> = (0..9_600)
            .map(|n| ((n * 7_919) % 1_000) as f32 / 1_000.0 - 0.5)
            .collect();
        assert!(
            pipeline
                .process_audio(&noise, &noise)
                .is_ok_and(|frames| frames >= 2)
        );

        let first = pipeline.pop_vad_frame().unwrap();
        let second = pipeline.pop_vad_frame().unwrap();
        assert_eq!(first.len(), VAD_CONTEXT + FRAME_SAMPLES);
        assert_eq!(first[..VAD_CONTEXT], [0.0; VAD_CONTEXT]);
        assert_eq!(second[..VAD_CONTEXT], first[FRAME_SAMPLES..]);
    }

    #[test]
    fn a_covered_chunk_brings_the_sound_up_to_its_end() {
        let mut pipeline = pipeline();
        let noise: Vec<f32> = (0..480_000_i64)
            .map(|n| ((n * 7_919) % 1_000) as f32 / 1_000.0 - 0.5)
            .collect();
        let mut heard = Vec::new();
        let mut chunks = Vec::new();
        for block in noise.chunks(4_800) {
            assert!(pipeline.process_audio(block, block).is_ok());
            while let Some(frame) = pipeline.pop_vad_frame() {
                heard.extend_from_slice(&frame[VAD_CONTEXT..]);
                chunks.extend(pipeline.update_vad(0.1, 0.95));
            }
        }
        chunks.extend(pipeline.flush());

        assert!(chunks.len() >= 2);
        for chunk in chunks {
            let sound = chunk.with_music().expect("the voice was covered");
            let end = chunk.chunk.end() as usize;
            let known = end.min(separation::SAMPLES);
            assert_eq!(sound.len(), separation::SAMPLES);
            assert_eq!(
                sound[separation::SAMPLES - known..],
                heard[end - known..end]
            );
        }
    }

    #[test]
    fn voice_frames_do_not_depend_on_how_the_audio_arrives() {
        let mut pipeline = pipeline();
        let noise: Vec<f32> = (0..48_000)
            .map(|n| ((n * 7_919) % 1_000) as f32 / 1_000.0 - 0.5)
            .collect();
        assert!(pipeline.process_audio(&noise, &noise).is_ok());
        let (mut heard, mut features) = (Vec::new(), Vec::new());
        while let Some(frame) = pipeline.pop_vad_frame() {
            heard.extend_from_slice(&frame[VAD_CONTEXT..]);
            features.extend(pipeline.voice_frames());
        }
        let whole = Fbank::default().features(&heard);
        assert_eq!(features.len(), whole.len());
        for (frame, expected) in features.chunks(BINS).zip(whole.chunks(BINS)) {
            let complete = BINS - CUT_BINS;
            assert_eq!(frame[..complete], expected[..complete]);
            assert_eq!(frame[complete..], [expected[complete - 1]; CUT_BINS]);
        }
    }

    #[test]
    fn unscored_audio_is_bounded_and_reported() {
        let mut pipeline = pipeline();
        let second = vec![0.1; 48_000];
        for _ in 0..20 {
            assert!(pipeline.process_audio(&second, &second).is_ok());
        }
        assert_eq!(pipeline.pending.len(), MAX_PENDING_SAMPLES);
        assert!((4.9..=5.0).contains(&pipeline.dropped_seconds()));
    }
}
