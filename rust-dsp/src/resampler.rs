use std::f64::consts::{FRAC_1_SQRT_2, PI};

use rubato::audioadapter_buffers::direct::InterleavedSlice;
use rubato::{Fft, FixedSync, ResampleError, Resampler, ResamplerConstructionError};

pub const OUTPUT_RATE: usize = 16_000;
const HIGH_PASS_HZ: f64 = 90.0;
const CHUNK_FRAMES: usize = 512;

/// Second-order Butterworth high-pass that removes bass below the voice range.
struct HighPass {
    b: [f64; 3],
    a: [f64; 2],
    z: [f64; 2],
}

impl HighPass {
    fn new(sample_rate: f64) -> Self {
        let omega = 2.0 * PI * HIGH_PASS_HZ / sample_rate;
        let alpha = omega.sin() / (2.0 * FRAC_1_SQRT_2);
        let cos = omega.cos();
        let a0 = 1.0 + alpha;
        let side = (1.0 + cos) / (2.0 * a0);
        Self {
            b: [side, -2.0 * side, side],
            a: [-2.0 * cos / a0, (1.0 - alpha) / a0],
            z: [0.0; 2],
        }
    }

    fn process(&mut self, x: f64) -> f64 {
        let y = self.b[0] * x + self.z[0];
        self.z[0] = self.b[1] * x - self.a[0] * y + self.z[1];
        self.z[1] = self.b[2] * x - self.a[1] * y;
        y
    }
}

/// Turns captured stereo audio into high-passed 16 kHz mono.
pub struct SpeechResampler {
    high_pass: HighPass,
    resampler: Fft<f32>,
    input: Vec<f32>,
    output: Vec<f32>,
}

impl SpeechResampler {
    pub fn new(input_rate: usize) -> Result<Self, ResamplerConstructionError> {
        let resampler = Fft::new(input_rate, OUTPUT_RATE, CHUNK_FRAMES, 1, FixedSync::Both)?;
        let output = vec![0.0; resampler.output_frames_max()];
        Ok(Self {
            high_pass: HighPass::new(input_rate as f64),
            resampler,
            input: Vec::new(),
            output,
        })
    }

    /// Feeds one block and passes every finished run of 16 kHz samples to `sink`.
    pub fn process(
        &mut self,
        left: &[f32],
        right: &[f32],
        mut sink: impl FnMut(&[f32]),
    ) -> Result<(), ResampleError> {
        for (&l, &r) in left.iter().zip(right) {
            let mono = (f64::from(l) + f64::from(r)) / 2.0;
            self.input.push(self.high_pass.process(mono) as f32);
        }
        let mut consumed = 0;
        loop {
            let needed = self.resampler.input_frames_next();
            let Some(block) = self.input.get(consumed..consumed + needed) else {
                break;
            };
            let capacity = self.output.len();
            let input =
                InterleavedSlice::new(block, 1, needed).expect("block holds `needed` frames");
            let mut output = InterleavedSlice::new_mut(&mut self.output, 1, capacity)
                .expect("output holds `capacity` frames");
            let (read, written) = self
                .resampler
                .process_into_buffer(&input, &mut output, None)?;
            sink(&self.output[..written]);
            consumed += read;
        }
        self.input.drain(..consumed);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn resample_tone(input_rate: usize, hz: f64) -> Vec<f32> {
        let tone: Vec<f32> = (0..input_rate * 2)
            .map(|n| (2.0 * PI * hz * n as f64 / input_rate as f64).sin() as f32)
            .collect();
        let mut resampler = SpeechResampler::new(input_rate).unwrap();
        let mut out = Vec::new();
        for block in tone.chunks(128) {
            resampler
                .process(block, block, |samples| out.extend_from_slice(samples))
                .unwrap();
        }
        out
    }

    fn steady_rms(samples: &[f32]) -> f32 {
        let steady = &samples[samples.len() / 2..];
        (steady.iter().map(|s| s * s).sum::<f32>() / steady.len() as f32).sqrt()
    }

    #[test]
    fn keeps_speech_tones_at_common_rates() {
        for rate in [44_100, 48_000, 96_000] {
            let out = resample_tone(rate, 1_000.0);
            assert!(
                out.len().abs_diff(2 * OUTPUT_RATE) < 1_024,
                "{rate}: {}",
                out.len()
            );
            assert!(
                (steady_rms(&out) - FRAC_1_SQRT_2 as f32).abs() < 0.01,
                "{rate}"
            );
        }
    }

    #[test]
    fn removes_sub_bass_and_aliases() {
        assert!(steady_rms(&resample_tone(48_000, 30.0)) < 0.1);
        assert!(steady_rms(&resample_tone(48_000, 12_000.0)) < 0.001);
    }
}
