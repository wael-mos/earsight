use std::f64::consts::PI;
use std::ops::Range;

use realfft::RealFftPlanner;
use realfft::num_complex::Complex;

const SAMPLE_RATE: f64 = 16_000.0;
const N_FFT: usize = 400;
const HOP: usize = 160;
pub const FRAMES: usize = 3_000;
const MAX_SAMPLES: usize = FRAMES * HOP;
const LOG_FLOOR: f64 = -10.0;

pub(crate) struct Filter {
    bins: Range<usize>,
    weights: Vec<f64>,
}

impl Filter {
    pub(crate) fn energy(&self, spectrum: &[Complex<f64>]) -> f64 {
        spectrum[self.bins.clone()]
            .iter()
            .zip(&self.weights)
            .map(|(value, weight)| value.norm_sqr() * weight)
            .sum()
    }
}

fn mel_to_hz(mel: f64) -> f64 {
    if mel < 15.0 {
        200.0 * mel / 3.0
    } else {
        1_000.0 * ((6.4_f64.ln() / 27.0) * (mel - 15.0)).exp()
    }
}

pub(crate) fn slaney_filters(mel_bins: usize, n_fft: usize) -> Vec<Filter> {
    let top = 15.0 + (SAMPLE_RATE / 2.0 / 1_000.0).ln() * 27.0 / 6.4_f64.ln();
    let edge = |i: usize| mel_to_hz(top * i as f64 / (mel_bins + 1) as f64);
    (0..mel_bins)
        .map(|m| {
            let (low, mid, high) = (edge(m), edge(m + 1), edge(m + 2));
            let weight = |bin: usize| {
                let hz = bin as f64 * SAMPLE_RATE / n_fft as f64;
                ((hz - low) / (mid - low))
                    .min((high - hz) / (high - mid))
                    .max(0.0)
                    * 2.0
                    / (high - low)
            };
            let bin_hz = SAMPLE_RATE / n_fft as f64;
            let bins = (low / bin_hz).floor() as usize
                ..((high / bin_hz).ceil() as usize + 1).min(n_fft / 2 + 1);
            Filter {
                weights: bins.clone().map(weight).collect(),
                bins,
            }
        })
        .collect()
}

/// Whisper's log-mel spectrogram, padded to 30 s and laid out as `[mel_bins, FRAMES]`.
/// Audio beyond 30 s is ignored.
pub fn log_mel(samples: &[f32], mel_bins: usize) -> Vec<f32> {
    let samples = &samples[..samples.len().min(MAX_SAMPLES)];
    let half = N_FFT / 2;
    let mut padded = vec![0.0_f64; MAX_SAMPLES + N_FFT];
    for (slot, &sample) in padded[half..].iter_mut().zip(samples) {
        *slot = f64::from(sample);
    }
    for i in 0..half {
        padded[i] = padded[N_FFT - i];
        padded[half + MAX_SAMPLES + i] = padded[half + MAX_SAMPLES - 2 - i];
    }

    let window: Vec<f64> = (0..N_FFT)
        .map(|n| 0.5 - 0.5 * (2.0 * PI * n as f64 / N_FFT as f64).cos())
        .collect();
    let filters = slaney_filters(mel_bins, N_FFT);
    let fft = RealFftPlanner::<f64>::new().plan_fft_forward(N_FFT);
    let mut frame = fft.make_input_vec();
    let mut spectrum = fft.make_output_vec();
    let mut scratch = fft.make_scratch_vec();
    let mut log_spec = vec![LOG_FLOOR; mel_bins * FRAMES];
    let mut peak = LOG_FLOOR;

    for t in 0..FRAMES {
        let source = &padded[t * HOP..t * HOP + N_FFT];
        if source.iter().all(|&x| x == 0.0) {
            continue;
        }
        for ((slot, x), w) in frame.iter_mut().zip(source).zip(&window) {
            *slot = x * w;
        }
        fft.process_with_scratch(&mut frame, &mut spectrum, &mut scratch)
            .expect("buffers come from the plan");
        for (m, filter) in filters.iter().enumerate() {
            let value = filter.energy(&spectrum).max(1e-10).log10();
            log_spec[m * FRAMES + t] = value;
            peak = peak.max(value);
        }
    }
    log_spec
        .into_iter()
        .map(|value| ((value.max(peak - 8.0) + 4.0) / 4.0) as f32)
        .collect()
}
