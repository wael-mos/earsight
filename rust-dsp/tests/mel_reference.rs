//! Compares the features with Hugging Face's `WhisperFeatureExtractor` and `CohereAsrFeatureExtractor`,
//! and with `kaldi-native-fbank`.
//! Regenerate the fixtures with `uv run tests/fixtures/generate.py`.

use dsp_core::cohere::{BINS, cohere_features};
use dsp_core::fbank::Fbank;
use dsp_core::mel::{FRAMES, log_mel};

const REFERENCE_FRAMES: usize = 120;

fn floats(bytes: &[u8]) -> Vec<f32> {
    let (values, _) = bytes.as_chunks();
    values.iter().copied().map(f32::from_le_bytes).collect()
}

fn signal() -> Vec<f32> {
    floats(include_bytes!("fixtures/signal.f32"))
}

fn assert_matches(mel_bins: usize, reference: &[u8]) {
    let reference = floats(reference);
    let actual = log_mel(&signal(), mel_bins);
    assert_eq!(actual.len(), mel_bins * FRAMES);
    assert_eq!(reference.len(), mel_bins * REFERENCE_FRAMES);
    for m in 0..mel_bins {
        for t in 0..REFERENCE_FRAMES {
            let (got, want) = (actual[m * FRAMES + t], reference[m * REFERENCE_FRAMES + t]);
            assert!(
                (got - want).abs() < 1e-4,
                "mel {m}, frame {t}: {got} != {want}"
            );
        }
    }
}

#[test]
fn matches_whisper_small() {
    assert_matches(80, include_bytes!("fixtures/mel80.f32"));
}

#[test]
fn matches_whisper_turbo() {
    assert_matches(128, include_bytes!("fixtures/mel128.f32"));
}

fn assert_frames_match(actual: &[f32], reference: &[f32], bins: usize, tolerance: f32) {
    assert_eq!(actual.len(), reference.len());
    for (i, (got, want)) in actual.iter().zip(reference).enumerate() {
        assert!(
            (got - want).abs() < tolerance,
            "frame {}, bin {}: {got} != {want}",
            i / bins,
            i % bins
        );
    }
}

#[test]
fn matches_cohere() {
    let reference = floats(include_bytes!("fixtures/cohere.f32"));
    assert_frames_match(&cohere_features(&signal()), &reference, BINS, 1e-3);
}

#[test]
fn matches_kaldi() {
    let reference = floats(include_bytes!("fixtures/fbank.f32"));
    let actual = Fbank::default().features(&signal());
    // Kaldi computes in 32 bits, which costs it precision in quiet bins next to loud ones.
    assert_frames_match(&actual, &reference, dsp_core::fbank::BINS, 5e-3);
}
