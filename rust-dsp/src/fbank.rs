use std::f64::consts::PI;
use std::sync::Arc;

use realfft::num_complex::Complex;
use realfft::{RealFftPlanner, RealToComplex};

pub(crate) const SAMPLE_RATE: f64 = 16_000.0;
pub const WINDOW: usize = 400;
pub const HOP: usize = 160;
const N_FFT: usize = 512;
pub(crate) const LOWEST_HZ: f64 = 20.0;
const PRE_EMPHASIS: f64 = 0.97;
const SAMPLE_SCALE: f64 = 32_768.0;
pub const BINS: usize = 80;

pub(crate) fn hz_to_mel(hz: f64) -> f64 {
    1_127.0 * (1.0 + hz / 700.0).ln()
}

/// The weight of every FFT bin below the Nyquist frequency in each triangular filter.
fn kaldi_filters() -> Vec<Vec<f64>> {
    let lowest = hz_to_mel(LOWEST_HZ);
    let step = (hz_to_mel(SAMPLE_RATE / 2.0) - lowest) / (BINS + 1) as f64;
    (0..BINS)
        .map(|m| {
            let low = lowest + m as f64 * step;
            (0..N_FFT / 2)
                .map(|bin| {
                    let mel = hz_to_mel(bin as f64 * SAMPLE_RATE / N_FFT as f64);
                    ((mel - low) / step)
                        .min((low + 2.0 * step - mel) / step)
                        .max(0.0)
                })
                .collect()
        })
        .collect()
}

/// Kaldi's log-mel features, which both voice models expect.
pub struct Fbank {
    window: Vec<f64>,
    filters: Vec<Vec<f64>>,
    fft: Arc<dyn RealToComplex<f64>>,
    frame: Vec<f64>,
    spectrum: Vec<Complex<f64>>,
    scratch: Vec<Complex<f64>>,
}

impl Default for Fbank {
    fn default() -> Self {
        let fft = RealFftPlanner::<f64>::new().plan_fft_forward(N_FFT);
        Self {
            window: (0..WINDOW)
                .map(|n| (0.5 - 0.5 * (2.0 * PI * n as f64 / (WINDOW - 1) as f64).cos()).powf(0.85))
                .collect(),
            filters: kaldi_filters(),
            frame: fft.make_input_vec(),
            spectrum: fft.make_output_vec(),
            scratch: fft.make_scratch_vec(),
            fft,
        }
    }
}

impl Fbank {
    /// Laid out as `[frames, BINS]`. Audio shorter than one window gives no frames.
    pub fn features(&mut self, samples: &[f32]) -> Vec<f32> {
        let mut features = Vec::new();
        for source in samples.windows(WINDOW).step_by(HOP) {
            let mean = source.iter().map(|&x| f64::from(x)).sum::<f64>() / WINDOW as f64;
            self.frame.fill(0.0);
            for n in 0..WINDOW {
                let current = f64::from(source[n]) - mean;
                let previous = f64::from(source[n.saturating_sub(1)]) - mean;
                self.frame[n] = (current - PRE_EMPHASIS * previous) * SAMPLE_SCALE * self.window[n];
            }
            self.fft
                .process_with_scratch(&mut self.frame, &mut self.spectrum, &mut self.scratch)
                .expect("buffers come from the plan");
            features.extend(self.filters.iter().map(|filter| {
                let energy: f64 = filter
                    .iter()
                    .zip(&self.spectrum)
                    .map(|(weight, value)| weight * value.norm_sqr())
                    .sum();
                energy.max(f64::from(f32::EPSILON)).ln() as f32
            }));
        }
        features
    }
}
