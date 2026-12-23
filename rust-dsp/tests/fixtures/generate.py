# /// script
# dependencies = ["kaldi-native-fbank", "numpy", "torch", "transformers"]
# ///
from pathlib import Path

import kaldi_native_fbank as knf
import numpy as np
from transformers import CohereAsrFeatureExtractor, WhisperFeatureExtractor

HERE = Path(__file__).parent
FRAMES = 120

t = np.arange(16_000) / 16_000
sweep = 0.4 * np.sin(2 * np.pi * (100 * t + 3_500 * t**2))
noise = 0.02 * np.random.default_rng(7).standard_normal(t.size)
signal = (sweep + noise).astype("<f4")
signal.tofile(HERE / "signal.f32")

for mel_bins in (80, 128):
    extractor = WhisperFeatureExtractor(feature_size=mel_bins)
    features = extractor(signal, sampling_rate=16_000, return_tensors="np").input_features[0]
    features[:, :FRAMES].astype("<f4").tofile(HERE / f"mel{mel_bins}.f32")

extractor = CohereAsrFeatureExtractor(dither=0.0)
features = extractor(signal, sampling_rate=16_000, return_tensors="np").input_features[0]
features[: signal.size // extractor.hop_length].astype("<f4").tofile(HERE / "cohere.f32")

options = knf.FbankOptions()
options.frame_opts.dither = 0
options.mel_opts.num_bins = 80
fbank = knf.OnlineFbank(options)
fbank.accept_waveform(16_000, (signal * 32_768).tolist())
np.stack([fbank.get_frame(i) for i in range(fbank.num_frames_ready)]).astype("<f4").tofile(HERE / "fbank.f32")
