use std::f64::consts::PI;

use realfft::RealFftPlanner;

use crate::mel::slaney_filters;

const WINDOW: usize = 400;
const HOP: usize = 160;
const N_FFT: usize = 512;
const PRE_EMPHASIS: f64 = 0.97;
const LOG_GUARD: f64 = 1.0 / (1 << 24) as f64;
const DEVIATION_GUARD: f64 = 1e-5;
pub const BINS: usize = 128;

/// The input of Cohere Transcribe: log-mel features with every bin brought to mean 0 and deviation 1,
/// laid out as `[frames, BINS]`. Only whole hops count, so there is one frame per 160 samples.
pub fn cohere_features(samples: &[f32]) -> Vec<f32> {
    let frames = samples.len() / HOP;
    let mut padded = vec![0.0_f64; samples.len() + WINDOW];
    let mut previous = 0.0;
    for (slot, &sample) in padded[WINDOW / 2..].iter_mut().zip(samples) {
        let current = f64::from(sample);
        *slot = current - PRE_EMPHASIS * previous;
        previous = current;
    }

    let window: Vec<f64> = (0..WINDOW)
        .map(|n| 0.5 - 0.5 * (2.0 * PI * n as f64 / (WINDOW - 1) as f64).cos())
        .collect();
    let filters = slaney_filters(BINS, N_FFT);
    let fft = RealFftPlanner::<f64>::new().plan_fft_forward(N_FFT);
    let mut frame = fft.make_input_vec();
    let mut spectrum = fft.make_output_vec();
    let mut scratch = fft.make_scratch_vec();
    let mut features = Vec::with_capacity(frames * BINS);

    for source in padded.windows(WINDOW).step_by(HOP).take(frames) {
        frame.fill(0.0);
        for ((slot, x), w) in frame.iter_mut().zip(source).zip(&window) {
            *slot = x * w;
        }
        fft.process_with_scratch(&mut frame, &mut spectrum, &mut scratch)
            .expect("buffers come from the plan");
        features.extend(
            filters
                .iter()
                .map(|filter| (filter.energy(&spectrum) + LOG_GUARD).ln()),
        );
    }

    for m in 0..BINS {
        let bin = || features.iter().skip(m).step_by(BINS);
        let mean = bin().sum::<f64>() / frames as f64;
        let squares: f64 = bin().map(|value| (value - mean).powi(2)).sum();
        let deviation = (squares / (frames as f64 - 1.0)).sqrt() + DEVIATION_GUARD;
        for value in features.iter_mut().skip(m).step_by(BINS) {
            *value = (*value - mean) / deviation;
        }
    }
    features.into_iter().map(|value| value as f32).collect()
}
