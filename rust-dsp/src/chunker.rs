use std::collections::VecDeque;

use crate::missed_voice::{CAREFUL_WAIT_FRAMES, LONGEST_WAIT_FRAMES, MissedVoice, SPEECH_PROBABILITY};

pub const FRAME_SAMPLES: usize = 512;

const END_PROBABILITY: f32 = 0.35;

// Durations in 32 ms frames.
const PRE_ROLL_FRAMES: usize = 10;
const HISTORY_FRAMES: usize = LONGEST_WAIT_FRAMES + PRE_ROLL_FRAMES;
const HANGOVER_FRAMES: usize = 13;
const MIN_SPEECH_FRAMES: usize = 8;
const MAX_FRAMES: usize = 250;
pub const CUT_SEARCH_FRAMES: usize = 125;
const PAUSE_FRAMES: usize = 5;

struct Frame {
    samples: Vec<f32>,
    start: u64,
    energy: f32,
    voice_probability: f32,
    speech: bool,
    /// Only the second detector can be relied on here, because music covers the voice.
    covered: bool,
    /// Speech under the careful rule, which waits longer before it trusts the second detector.
    carefully_heard: bool,
}

#[derive(Default)]
struct Segment {
    frames: Vec<Frame>,
    trailing_silence: usize,
    /// Set when this segment is the remainder of a chunk cut at the length cap.
    continued: bool,
}

impl Segment {
    fn speech_needed(&self) -> usize {
        if self.continued { 1 } else { MIN_SPEECH_FRAMES }
    }

    fn is_worth_transcribing(&self) -> bool {
        self.frames.iter().filter(|frame| frame.speech).count() >= self.speech_needed()
    }

    fn chunk(&self, capped: bool) -> Chunk {
        let carefully_heard = self.frames.iter().filter(|frame| frame.carefully_heard).count();
        Chunk {
            weak: carefully_heard < self.speech_needed(),
            ..Chunk::from_frames(&self.frames, capped)
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Chunk {
    pub samples: Vec<f32>,
    /// Position of the first sample in the 16 kHz capture timeline.
    pub start: u64,
    /// True when the length cap ended the chunk instead of a pause.
    pub capped: bool,
    /// True when music covers the voice in at least half of the chunk.
    pub covered: bool,
    /// True when only the shorter wait for the second detector made this a phrase.
    pub weak: bool,
}

impl Chunk {
    fn from_frames(frames: &[Frame], capped: bool) -> Self {
        Self {
            start: frames.first().map_or(0, |frame| frame.start),
            samples: frames
                .iter()
                .flat_map(|frame| &frame.samples)
                .copied()
                .collect(),
            capped,
            covered: 2 * frames.iter().filter(|frame| frame.covered).count() >= frames.len(),
            weak: false,
        }
    }

    /// Position just after the last sample.
    pub fn end(&self) -> u64 {
        self.start + self.samples.len() as u64
    }
}

/// Groups scored frames into speech chunks of at most eight seconds.
pub struct Chunker {
    /// The latest frames outside any segment.
    history: VecDeque<Frame>,
    segment: Option<Segment>,
    missed_voice: MissedVoice,
    careful_voice: MissedVoice,
}

impl Default for Chunker {
    fn default() -> Self {
        Self {
            history: VecDeque::new(),
            segment: None,
            missed_voice: MissedVoice::default(),
            careful_voice: MissedVoice::waiting(CAREFUL_WAIT_FRAMES),
        }
    }
}

impl Chunker {
    /// `speech_probability` comes from Silero, `voice_probability` from the detector that also hears singing.
    pub fn push(
        &mut self,
        samples: Vec<f32>,
        start: u64,
        speech_probability: f32,
        voice_probability: f32,
    ) -> Option<Chunk> {
        let step = self
            .missed_voice
            .push(speech_probability, voice_probability);
        let careful = self
            .careful_voice
            .push(speech_probability, voice_probability);
        let heard_with = |trusted: bool| {
            if trusted {
                speech_probability.max(voice_probability)
            } else {
                speech_probability
            }
        };
        let probability = heard_with(step.trusted);
        let frame = Frame {
            energy: samples.iter().map(|s| s * s).sum(),
            voice_probability,
            speech: probability > SPEECH_PROBABILITY,
            covered: step.trusted,
            carefully_heard: heard_with(careful.trusted) > SPEECH_PROBABILITY,
            samples,
            start,
        };

        let Some(segment) = &mut self.segment else {
            let starts = frame.speech;
            self.history.push_back(frame);
            if self.history.len() > HISTORY_FRAMES {
                self.history.pop_front();
            }
            if starts {
                let kept = PRE_ROLL_FRAMES + step.found.map_or(0, |frames| frames - 1);
                let mut frames: Vec<Frame> = self.history.drain(..).collect();
                frames.drain(..frames.len().saturating_sub(kept));
                cover(&mut frames, step.found);
                self.segment = Some(Segment {
                    frames,
                    ..Segment::default()
                });
            }
            return None;
        };

        segment.frames.push(frame);
        cover(&mut segment.frames, step.found);
        cover_carefully(&mut segment.frames, careful.found);
        if probability < END_PROBABILITY {
            segment.trailing_silence += 1;
        } else {
            segment.trailing_silence = 0;
        }

        if segment.trailing_silence >= HANGOVER_FRAMES {
            self.flush()
        } else if segment.frames.len() >= MAX_FRAMES {
            Some(cut_at_quietest_pause(segment))
        } else {
            None
        }
    }

    /// Ends the current segment, returning it unless it was only a blip.
    pub fn flush(&mut self) -> Option<Chunk> {
        self.segment
            .take()
            .filter(Segment::is_worth_transcribing)
            .map(|segment| segment.chunk(false))
    }

    /// A copy of the phrase being spoken, once enough of it has been heard.
    pub fn in_progress(&self) -> Option<Chunk> {
        self.segment
            .as_ref()
            .filter(|segment| segment.is_worth_transcribing())
            .map(|segment| segment.chunk(false))
    }
}

/// Marks the frames of a miss that were heard before it was clear that a voice was being missed.
fn cover(frames: &mut [Frame], found: Option<usize>) {
    for frame in frames.iter_mut().rev().take(found.unwrap_or(0)) {
        frame.covered = true;
        frame.speech |= frame.voice_probability > SPEECH_PROBABILITY;
    }
}

/// What `cover` does for the careful rule.
fn cover_carefully(frames: &mut [Frame], found: Option<usize>) {
    for frame in frames.iter_mut().rev().take(found.unwrap_or(0)) {
        frame.carefully_heard |= frame.voice_probability > SPEECH_PROBABILITY;
    }
}

/// A single quiet frame is often a soft consonant inside a word, so this looks for a short pause instead.
/// Among equally quiet ones the latest wins, which keeps the chunk long.
fn cut_at_quietest_pause(segment: &mut Segment) -> Chunk {
    let search_start = segment.frames.len() - CUT_SEARCH_FRAMES;
    let loudness: Vec<f32> = segment.frames[search_start..]
        .windows(PAUSE_FRAMES)
        .map(|pause| pause.iter().map(|frame| frame.energy).sum())
        .collect();
    let quietest = (0..loudness.len())
        .rev()
        .min_by(|&a, &b| loudness[a].total_cmp(&loudness[b]))
        .expect("the search window is longer than a pause");
    let rest = segment
        .frames
        .split_off(search_start + quietest + PAUSE_FRAMES / 2 + 1);
    let chunk = segment.chunk(true);
    segment.frames = rest;
    segment.trailing_silence = segment.trailing_silence.min(segment.frames.len());
    segment.continued = true;
    chunk
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Feed {
        chunker: Chunker,
        position: u64,
        chunks: Vec<Chunk>,
    }

    impl Feed {
        fn new() -> Self {
            Self {
                chunker: Chunker::default(),
                position: 0,
                chunks: Vec::new(),
            }
        }

        fn frames(&mut self, count: usize, probability: f32, level: f32) {
            self.sung_frames(count, probability, 0.0, level);
        }

        fn sung_frames(&mut self, count: usize, speech: f32, voice: f32, level: f32) {
            for _ in 0..count {
                let frame = vec![level; FRAME_SAMPLES];
                self.chunks
                    .extend(self.chunker.push(frame, self.position, speech, voice));
                self.position += FRAME_SAMPLES as u64;
            }
        }
    }

    #[test]
    fn emits_speech_with_pre_roll_after_the_hangover() {
        let mut feed = Feed::new();
        feed.frames(50, 0.0, 0.0);
        feed.frames(30, 0.9, 0.5);
        feed.frames(HANGOVER_FRAMES - 1, 0.1, 0.0);
        assert!(feed.chunks.is_empty());
        feed.frames(1, 0.1, 0.0);

        let [chunk] = &feed.chunks[..] else {
            panic!("expected one chunk")
        };
        assert!(!chunk.capped);
        assert_eq!(
            chunk.start,
            (51 - PRE_ROLL_FRAMES as u64) * FRAME_SAMPLES as u64
        );
        assert_eq!(
            chunk.samples.len(),
            (PRE_ROLL_FRAMES - 1 + 30 + HANGOVER_FRAMES) * FRAME_SAMPLES
        );
    }

    #[test]
    fn a_phrase_can_be_read_while_it_is_spoken() {
        let mut feed = Feed::new();
        feed.frames(MIN_SPEECH_FRAMES - 1, 0.9, 0.5);
        assert_eq!(feed.chunker.in_progress(), None);
        feed.frames(13, 0.9, 0.5);
        let so_far = feed.chunker.in_progress().expect("enough speech was heard");
        assert_eq!(so_far.samples.len(), 20 * FRAME_SAMPLES);
        feed.frames(HANGOVER_FRAMES, 0.1, 0.0);
        assert_eq!(feed.chunker.in_progress(), None);
        assert!(feed.chunks[0].samples.starts_with(&so_far.samples));
    }

    #[test]
    fn singing_that_silero_misses_is_kept_from_its_first_frame() {
        let mut feed = Feed::new();
        feed.frames(100, 0.0, 0.0);
        feed.sung_frames(100, 0.1, 0.95, 0.5);
        feed.sung_frames(HANGOVER_FRAMES, 0.1, 0.1, 0.0);

        let [chunk] = &feed.chunks[..] else {
            panic!("expected one chunk")
        };
        assert!(chunk.covered);
        assert!(!chunk.weak);
        assert_eq!(
            chunk.start,
            (101 - PRE_ROLL_FRAMES as u64) * FRAME_SAMPLES as u64
        );
        assert_eq!(chunk.end(), feed.position);
    }

    #[test]
    fn singing_only_the_shorter_wait_finds_is_weak() {
        let mut feed = Feed::new();
        feed.frames(100, 0.0, 0.0);
        feed.sung_frames(CAREFUL_WAIT_FRAMES - 10, 0.1, 0.95, 0.5);
        feed.sung_frames(HANGOVER_FRAMES, 0.1, 0.1, 0.0);

        let [chunk] = &feed.chunks[..] else {
            panic!("expected one chunk")
        };
        assert!(chunk.covered);
        assert!(chunk.weak);
    }

    #[test]
    fn speech_is_never_weak() {
        let mut feed = Feed::new();
        feed.frames(30, 0.9, 0.5);
        feed.frames(HANGOVER_FRAMES, 0.1, 0.0);
        assert!(!feed.chunks[0].weak);
    }

    #[test]
    fn short_misses_leave_speech_as_it_was() {
        let phrases = |voice: f32| {
            let mut feed = Feed::new();
            for _ in 0..5 {
                feed.sung_frames(40, 0.9, voice, 0.5);
                feed.sung_frames(LONGEST_WAIT_FRAMES / 2, 0.1, voice, 0.0);
            }
            feed.chunks
        };
        assert_eq!(phrases(0.99), phrases(0.0));
        assert!(phrases(0.99).iter().all(|chunk| !chunk.covered));
    }

    #[test]
    fn drops_blips() {
        let mut feed = Feed::new();
        feed.frames(MIN_SPEECH_FRAMES - 1, 0.9, 0.5);
        feed.frames(40, 0.1, 0.0);
        assert!(feed.chunks.is_empty());
    }

    #[test]
    fn short_dips_do_not_split_a_phrase() {
        let mut feed = Feed::new();
        feed.frames(20, 0.9, 0.5);
        feed.frames(HANGOVER_FRAMES - 1, 0.1, 0.0);
        feed.frames(20, 0.9, 0.5);
        feed.frames(HANGOVER_FRAMES, 0.1, 0.0);
        assert_eq!(feed.chunks.len(), 1);
    }

    #[test]
    fn continuous_sound_is_cut_in_a_pause_without_losing_audio() {
        let mut feed = Feed::new();
        feed.frames(180, 0.9, 0.5);
        feed.frames(PAUSE_FRAMES, 0.9, 0.1);
        feed.frames(50, 0.9, 0.5);
        feed.frames(1, 0.9, 0.0);
        feed.frames(2_000, 0.9, 0.5);
        let tail = feed.chunker.flush().expect("the remainder is still speech");
        feed.chunks.push(tail);

        assert!(feed.chunks[0].capped);
        assert_eq!(feed.chunks[0].samples.len(), 183 * FRAME_SAMPLES);
        let mut expected_start = 0;
        for chunk in &feed.chunks {
            assert!(chunk.samples.len() <= MAX_FRAMES * FRAME_SAMPLES);
            assert_eq!(chunk.start, expected_start);
            expected_start += chunk.samples.len() as u64;
        }
        assert_eq!(expected_start, feed.position);
    }

    #[test]
    fn a_short_tail_after_a_cap_is_kept() {
        let mut feed = Feed::new();
        feed.frames(MAX_FRAMES - 3, 0.9, 0.5);
        feed.frames(1, 0.9, 0.01);
        feed.frames(4, 0.9, 0.5);
        feed.frames(HANGOVER_FRAMES, 0.1, 0.0);
        assert_eq!(feed.chunks.len(), 2);
        assert!(!feed.chunks[1].capped);
    }
}
