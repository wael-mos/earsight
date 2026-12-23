use crate::fbank::{BINS, Fbank};

/// Kaldi's log-mel features with the mean of each bin removed, laid out as `[frames, BINS]`.
/// This is the input of the CAM++ voice model. Audio shorter than one window gives no frames.
pub fn voice_features(samples: &[f32]) -> Vec<f32> {
    let mut features = Fbank::default().features(samples);
    let frames = features.len() / BINS;
    for m in 0..BINS {
        let mean = features.iter().skip(m).step_by(BINS).sum::<f32>() / frames as f32;
        for value in features.iter_mut().skip(m).step_by(BINS) {
            *value -= mean;
        }
    }
    features
}

#[cfg(test)]
mod tests {
    use std::f64::consts::PI;

    use super::*;
    use crate::fbank::{LOWEST_HZ, SAMPLE_RATE, WINDOW, hz_to_mel};

    #[test]
    fn a_tone_starting_halfway_stands_out_in_its_own_bin() {
        let samples: Vec<f32> = (0..16_000)
            .map(|n| {
                let tone = (2.0 * PI * 1_000.0 * n as f64 / SAMPLE_RATE).sin() as f32;
                if n < 8_000 { tone * 0.001 } else { tone * 0.5 }
            })
            .collect();
        let features = voice_features(&samples);
        assert_eq!(features.len(), 98 * BINS);

        let last = &features[97 * BINS..];
        let loudest = (0..BINS)
            .max_by(|&a, &b| last[a].total_cmp(&last[b]))
            .unwrap();
        let step = (hz_to_mel(8_000.0) - hz_to_mel(LOWEST_HZ)) / (BINS + 1) as f64;
        let expected = (hz_to_mel(1_000.0) - hz_to_mel(LOWEST_HZ)) / step - 1.0;
        assert!(last[expected.round() as usize] > 2.0);
        assert!(last[loudest] > 2.0 && features[loudest] < -2.0);
    }

    #[test]
    fn audio_shorter_than_a_window_has_no_features() {
        assert!(voice_features(&[0.1; WINDOW - 1]).is_empty());
    }
}
