# /// script
# requires-python = "==3.12.*"
# dependencies = ["fireredvad", "huggingface-hub", "onnx", "torch", "torchaudio"]
# ///
"""Writes extension/public/missed-voice.onnx from FireRedVAD's live detector. Run with `uv run tools/export-missed-voice.py`.

The graph takes Kaldi log-mel frames and normalises them itself. Its memory goes in and out as one tensor.
"""

from pathlib import Path

import torch
from fireredvad import FireRedStreamVad
from huggingface_hub import snapshot_download

REPO = "FireRedTeam/FireRedVAD"
TARGET = Path(__file__).parent.parent / "extension/public/missed-voice.onnx"

weights = Path(snapshot_download(REPO, allow_patterns="Stream-VAD/*")) / "Stream-VAD"
detector = FireRedStreamVad.from_pretrained(str(weights))
network, normalisation = detector.vad_model, detector.audio_feat.cmvn
filters = [network.dfsmn.fsmn1, *(block.fsmn for block in network.dfsmn.fsmns)]
assert all(f.N2 == 0 for f in filters), "a live detector must not look ahead"


class Live(torch.nn.Module):
    def __init__(self):
        super().__init__()
        self.network = network
        self.register_buffer("mean", torch.tensor(normalisation.means, dtype=torch.float32))
        self.register_buffer("scale", torch.tensor(normalisation.inverse_std_variances, dtype=torch.float32))

    def forward(self, features, memory):
        caches = [memory[i : i + 1] for i in range(len(filters))]
        voice, caches = self.network((features - self.mean) * self.scale, caches=caches)
        return voice[0, :, 0], torch.cat(caches)


memory = torch.zeros(len(filters), filters[0].lookback_filter.in_channels, filters[0].lookback_padding)
torch.onnx.export(
    Live().eval(),
    (torch.zeros(1, 3, 80), memory),
    str(TARGET),
    dynamo=False,
    opset_version=17,
    input_names=["features", "memory"],
    output_names=["voice", "next_memory"],
    dynamic_axes={"features": {1: "frames"}, "voice": {0: "frames"}},
)
print(f"{TARGET}: {TARGET.stat().st_size} bytes, memory {list(memory.shape)}")
