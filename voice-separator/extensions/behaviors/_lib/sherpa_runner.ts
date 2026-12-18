// SPDX-License-Identifier: MIT
/**
 * The Python program that drives sherpa-onnx, which has no diarization
 * command of its own. The extension passes it to the interpreter with `-c`, so
 * nothing but the interpreter and the `sherpa-onnx`, `numpy` and `soundfile`
 * packages has to be installed. Arguments: model directory (holding
 * `segmentation.onnx` and `embedding.onnx`), the WAV, the number of voices (0
 * for automatic) and the clustering threshold. It prints the segments as JSON;
 * it writes no audio and no embeddings. @module
 */
export const SHERPA_RUNNER = `import json, os, sys
import numpy as np
import soundfile as sf
import sherpa_onnx

model_dir, wav = sys.argv[1], sys.argv[2]
num_voices = int(sys.argv[3]) if len(sys.argv) > 3 else 0
threshold = float(sys.argv[4]) if len(sys.argv) > 4 else 1.0
samples, rate = sf.read(wav, dtype="float32", always_2d=True)
samples = np.ascontiguousarray(samples[:, 0])
if rate != 16000:
    sys.exit("expected 16 kHz audio, got %d" % rate)
cfg = sherpa_onnx.OfflineSpeakerDiarizationConfig(
    segmentation=sherpa_onnx.OfflineSpeakerSegmentationModelConfig(
        pyannote=sherpa_onnx.OfflineSpeakerSegmentationPyannoteModelConfig(
            model=os.path.join(model_dir, "segmentation.onnx")),
        num_threads=4),
    embedding=sherpa_onnx.SpeakerEmbeddingExtractorConfig(
        model=os.path.join(model_dir, "embedding.onnx"), num_threads=4),
    clustering=sherpa_onnx.FastClusteringConfig(
        num_clusters=num_voices if num_voices > 0 else -1, threshold=threshold),
    min_duration_on=0.3, min_duration_off=0.5)
if not cfg.validate():
    sys.exit("invalid sherpa-onnx config")
result = sherpa_onnx.OfflineSpeakerDiarization(cfg).process(samples).sort_by_start_time()
print(json.dumps([
    {"start_ms": round(s.start * 1000), "end_ms": round(s.end * 1000), "voice": "speaker_%02d" % s.speaker}
    for s in result]))
`;
