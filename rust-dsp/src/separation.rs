use std::f32::consts::PI;

use realfft::RealFftPlanner;
use realfft::num_complex::Complex;

const N_FFT: usize = 2_048;
const BINS: usize = N_FFT / 2 + 1;
const FRAMES: usize = 1_100;
/// 10 ms at the model's 44.1 kHz, and at the 16 kHz of everything else here.
const HOP: usize = 441;
const HOP_16K: usize = 160;
const MODEL_SAMPLES: usize = (FRAMES - 1) * HOP;
/// The 16 kHz audio that fills the model's window, just under 11 seconds.
pub const SAMPLES: usize = (FRAMES - 1) * HOP_16K;
const CHANNELS: usize = 2;

/// Stretches or shrinks the whole signal to `length` samples by way of its spectrum.
fn resample(signal: &[f32], length: usize) -> Vec<f32> {
    let mut planner = RealFftPlanner::<f32>::new();
    let forward = planner.plan_fft_forward(signal.len());
    let mut spectrum = forward.make_output_vec();
    forward
        .process(&mut signal.to_vec(), &mut spectrum)
        .expect("buffers come from the plan");

    let backward = planner.plan_fft_inverse(length);
    spectrum.resize(length / 2 + 1, Complex::ZERO);
    spectrum[0].im = 0.0;
    spectrum[length / 2].im = 0.0;
    let mut output = backward.make_output_vec();
    backward
        .process(&mut spectrum, &mut output)
        .expect("buffers come from the plan");
    let scale = 1.0 / signal.len() as f32;
    output.iter_mut().for_each(|sample| *sample *= scale);
    output
}

fn hann() -> Vec<f32> {
    (0..N_FFT)
        .map(|n| 0.5 - 0.5 * (2.0 * PI * n as f32 / N_FFT as f32).cos())
        .collect()
}

/// A window of sound in the form the Mel-Band RoFormer separation model works with.
pub struct MixedSound {
    /// `[FRAMES, BINS]`.
    spectrum: Vec<Complex<f32>>,
}

impl MixedSound {
    /// Takes `SAMPLES` samples of 16 kHz mono.
    pub fn new(samples: &[f32]) -> Self {
        assert_eq!(samples.len(), SAMPLES, "the model has one window size");
        let sound = resample(samples, MODEL_SAMPLES);
        let edge = N_FFT / 2;
        let padded: Vec<f32> = (sound[1..=edge].iter().rev())
            .chain(&sound)
            .chain(
                sound[MODEL_SAMPLES - edge - 1..MODEL_SAMPLES - 1]
                    .iter()
                    .rev(),
            )
            .copied()
            .collect();

        let window = hann();
        let fft = RealFftPlanner::<f32>::new().plan_fft_forward(N_FFT);
        let mut frame = fft.make_input_vec();
        let mut bins = fft.make_output_vec();
        let mut scratch = fft.make_scratch_vec();
        let mut spectrum = Vec::with_capacity(FRAMES * BINS);
        for source in padded.windows(N_FFT).step_by(HOP) {
            for (value, (sample, weight)) in frame.iter_mut().zip(source.iter().zip(&window)) {
                *value = sample * weight;
            }
            fft.process_with_scratch(&mut frame, &mut bins, &mut scratch)
                .expect("buffers come from the plan");
            spectrum.extend_from_slice(&bins);
        }
        Self { spectrum }
    }

    /// The model's input, `[bins and channels interleaved, FRAMES, real and imaginary]`. Both channels are the same.
    pub fn model_input(&self) -> Vec<f32> {
        let mut input = Vec::with_capacity(BINS * CHANNELS * FRAMES * 2);
        for bin in 0..BINS {
            for _ in 0..CHANNELS {
                for frame in 0..FRAMES {
                    let value = self.spectrum[frame * BINS + bin];
                    input.extend([value.re, value.im]);
                }
            }
        }
        input
    }

    /// The last `length` samples of the voice at 16 kHz. `masks` is laid out like the input.
    pub fn voice(&self, masks: &[f32], length: usize) -> Vec<f32> {
        let (masks, _) = masks.as_chunks::<2>();
        let window = hann();
        let fft = RealFftPlanner::<f32>::new().plan_fft_inverse(N_FFT);
        let mut bins = fft.make_input_vec();
        let mut frame = fft.make_output_vec();
        let mut scratch = fft.make_scratch_vec();
        let mut padded = vec![0.0; MODEL_SAMPLES + N_FFT];
        let mut weights = vec![0.0; MODEL_SAMPLES + N_FFT];
        for t in 0..FRAMES {
            for (bin, value) in bins.iter_mut().enumerate() {
                let mask = (0..CHANNELS)
                    .map(|channel| masks[(bin * CHANNELS + channel) * FRAMES + t])
                    .fold(Complex::ZERO, |sum, [re, im]| sum + Complex::new(re, im));
                *value = self.spectrum[t * BINS + bin] * mask / CHANNELS as f32;
            }
            bins[0].im = 0.0;
            bins[BINS - 1].im = 0.0;
            fft.process_with_scratch(&mut bins, &mut frame, &mut scratch)
                .expect("buffers come from the plan");
            for (n, (sample, weight)) in frame.iter().zip(&window).enumerate() {
                padded[t * HOP + n] += sample * weight / N_FFT as f32;
                weights[t * HOP + n] += weight * weight;
            }
        }
        let edge = N_FFT / 2;
        let sound: Vec<f32> = padded[edge..edge + MODEL_SAMPLES]
            .iter()
            .zip(&weights[edge..])
            .map(|(sample, weight)| sample / weight)
            .collect();
        resample(&sound, SAMPLES).split_off(SAMPLES - length)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(hz: f32) -> Vec<f32> {
        (0..SAMPLES)
            .map(|n| {
                let fade = (PI * n as f32 / SAMPLES as f32).sin();
                let turns = f64::from(hz) * n as f64 / 16_000.0;
                0.5 * fade * (2.0 * PI * turns.fract() as f32).sin()
            })
            .collect()
    }

    /// Masks that keep the bins below `limit` and silence the others.
    fn keep_below(limit: usize) -> Vec<f32> {
        (0..BINS * CHANNELS * FRAMES)
            .flat_map(|i| [f32::from(i / (CHANNELS * FRAMES) < limit), 0.0])
            .collect()
    }

    fn assert_close(actual: &[f32], expected: &[f32]) {
        assert_eq!(actual.len(), expected.len());
        for (n, (got, want)) in actual.iter().zip(expected).enumerate() {
            assert!((got - want).abs() < 2e-3, "sample {n}: {got} != {want}");
        }
    }

    #[test]
    fn a_mask_of_ones_returns_the_end_of_the_sound() {
        let sound = tone(440.0);
        let voice = MixedSound::new(&sound).voice(&keep_below(BINS), 48_000);
        assert_close(&voice, &sound[SAMPLES - 48_000..]);
    }

    #[test]
    fn masked_sound_is_removed() {
        let voice = tone(440.0);
        let mix: Vec<f32> = voice
            .iter()
            .zip(tone(5_000.0))
            .map(|(a, b)| a + b)
            .collect();
        let limit = 2_000 * N_FFT / 44_100;
        let separated = MixedSound::new(&mix).voice(&keep_below(limit), SAMPLES);
        assert_close(&separated, &voice);
    }

    #[test]
    fn the_model_input_holds_every_bin_twice() {
        let input = MixedSound::new(&tone(440.0)).model_input();
        assert_eq!(input.len(), 2_050 * 1_100 * 2);
        let row = FRAMES * 2;
        assert_eq!(input[40 * row..41 * row], input[41 * row..42 * row]);
        assert_ne!(input[40 * row..41 * row], input[42 * row..43 * row]);
    }
}
