/// Above this, Silero hears speech.
pub const SPEECH_PROBABILITY: f32 = 0.50;
const SURE_PROBABILITY: f32 = 0.80;

// Durations in 32 ms frames.
const WAIT_FRAMES: usize = 31;
/// The wait used until 2026-12-23. What only the shorter wait finds is often a sample or chop, so it is shown only when its caption is sure.
pub const CAREFUL_WAIT_FRAMES: usize = 63;
const DIP_FRAMES: usize = 9;
const TRUST_FRAMES: usize = 312;
/// The most frames that `Step::found` can reach back.
pub const LONGEST_WAIT_FRAMES: usize = WAIT_FRAMES + DIP_FRAMES;

#[derive(Debug, Default, Clone, Copy, PartialEq)]
pub struct Step {
    /// The second detector counts for this frame.
    pub trusted: bool,
    /// Set when trust begins: how many frames ago the missed voice started, this frame included.
    pub found: Option<usize>,
}

#[derive(Default)]
struct Miss {
    frames: usize,
    dip: usize,
}

/// Decides when Silero is missing a voice, which happens when music covers the singing.
/// In speech the second detector also hears voices in pauses and noise, but never for this long.
pub struct MissedVoice {
    wait_frames: usize,
    miss: Option<Miss>,
    trust_left: usize,
}

impl Default for MissedVoice {
    fn default() -> Self {
        Self::waiting(WAIT_FRAMES)
    }
}

impl MissedVoice {
    pub fn waiting(wait_frames: usize) -> Self {
        Self {
            wait_frames,
            miss: None,
            trust_left: 0,
        }
    }

    pub fn push(&mut self, speech_probability: f32, voice_probability: f32) -> Step {
        let heard = speech_probability > SPEECH_PROBABILITY;
        let missed = !heard && voice_probability > SURE_PROBABILITY;
        if missed {
            let miss = self.miss.get_or_insert_default();
            miss.frames += 1;
            miss.dip = 0;
        } else if let Some(miss) = &mut self.miss {
            miss.frames += 1;
            miss.dip += 1;
            if heard || miss.dip > DIP_FRAMES {
                self.miss = None;
            }
        }

        let missed_frames = self.miss.as_ref().map_or(0, |miss| miss.frames);
        let sure = missed && missed_frames >= self.wait_frames;
        let step = Step {
            trusted: sure || self.trust_left > 0,
            found: (sure && self.trust_left == 0).then_some(missed_frames),
        };
        self.trust_left = if sure {
            TRUST_FRAMES
        } else {
            self.trust_left.saturating_sub(1)
        };
        step
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn push(rule: &mut MissedVoice, frames: usize, speech: f32, voice: f32) -> Vec<Step> {
        (0..frames).map(|_| rule.push(speech, voice)).collect()
    }

    #[test]
    fn a_short_miss_changes_nothing() {
        let mut rule = MissedVoice::default();
        for _ in 0..20 {
            let mut steps = push(&mut rule, WAIT_FRAMES - 1, 0.1, 0.95);
            steps.extend(push(&mut rule, 1, 0.9, 0.95));
            assert!(steps.iter().all(|&step| step == Step::default()));
        }
    }

    #[test]
    fn an_unsure_second_detector_changes_nothing() {
        let steps = push(&mut MissedVoice::default(), 1_000, 0.1, SURE_PROBABILITY);
        assert!(steps.iter().all(|&step| step == Step::default()));
    }

    #[test]
    fn a_long_miss_is_found_from_its_start_and_trusted_for_a_while() {
        let mut rule = MissedVoice::default();
        let before_dip = WAIT_FRAMES / 2;
        push(&mut rule, before_dip, 0.1, 0.95);
        push(&mut rule, DIP_FRAMES, 0.1, 0.2);
        let steps = push(&mut rule, WAIT_FRAMES - before_dip - DIP_FRAMES, 0.1, 0.95);
        let (last, earlier) = steps.split_last().unwrap();
        assert!(earlier.iter().all(|&step| step == Step::default()));
        assert_eq!(
            *last,
            Step {
                trusted: true,
                found: Some(WAIT_FRAMES)
            }
        );

        let after = push(&mut rule, TRUST_FRAMES + 1, 0.9, 0.95);
        assert!(after.iter().all(|step| step.found.is_none()));
        assert!(after[..TRUST_FRAMES].iter().all(|step| step.trusted));
        assert!(!after[TRUST_FRAMES].trusted);
    }
}
