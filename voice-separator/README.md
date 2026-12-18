# Voice separator

A Swamp behavior that tells the voices in one recording apart. `separate` runs a local speaker-diarization engine over one WAV and records who spoke when as segments: a start and end in milliseconds on the WAV's own clock, and a voice. The definition owns the engine and its model, like an agent definition owns its model; a call gives only the WAV.

The WAV is read where it is and never copied. The engine runs under a macOS sandbox with the network denied (`sandbox-exec` with `(deny network*)`), so no audio leaves the machine. Records hold times, counts and measurements only: no audio and no voice embeddings. A voice is named `voice-1`, `voice-2`, ... in order of first speech, whatever the engine called it.

## Installation

Install the extension in your Swamp repository:

```sh
swamp extension pull @josh/voice-separator
```

The extension needs Swamp 20261026.182207.0 or newer, macOS on Apple silicon (it uses `/usr/bin/sandbox-exec` and `/usr/bin/time`), and one engine installed locally. `llmPolicy` reads LM Studio's `lms` command (default `~/.lmstudio/bin/lms`).

## Engines

`engine` is one of these. Each is installed outside this extension, with its model files in a folder you pin.

| `engine` | Engine | `binary` | Output read |
| --- | --- | --- | --- |
| `speakrs` | [speakrs](https://github.com/avencera/speakrs), pyannote community-1 on Core ML | the `speakrs` command | RTTM on stdout |
| `fluidaudio` | [FluidAudio](https://github.com/FluidInference/FluidAudio)'s offline VBx diarizer | `fluidaudiocli` | JSON file |
| `fluidaudio-sortformer` | FluidAudio's NVIDIA Sortformer, at most 4 voices | `fluidaudiocli` | JSON file |
| `sherpa-onnx` | [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) offline diarization | a Python interpreter with `sherpa-onnx`, `numpy` and `soundfile`; the extension passes it a small built-in runner with `-I -c` | JSON on stdout |
| `speakerkit` | [SpeakerKit](https://github.com/argmaxinc/argmax-oss-swift) (`argmax-cli diarize`) | `argmax-cli` | RTTM file |

Setting `extraArgs` adds command-line arguments after the ones the extension sets; for `speakrs`, an extra `--mode` replaces the default `--mode coreml`.

Engine notes:

- **FluidAudio** downloads and loads its models from `~/Library/Application Support/FluidAudio/Models` of the real user account, ignoring `$HOME`. Set `environment` to `{"CFFIXED_USER_HOME": "<dir>"}` to keep them elsewhere, and point `modelDir` at the model folder inside it (`<dir>/Library/Application Support/FluidAudio/Models/speaker-diarization` or `.../sortformer`). The run is sandboxed with no network, so fetch the models first, with the network on and a test file.
- **sherpa-onnx**: `modelDir` holds `segmentation.onnx` and `embedding.onnx`. Its default clustering threshold (0.5) splits one person into dozens of voices on a real group call; this extension passes `clusteringThreshold`, default 1.0, which was tuned on a single call.
- **SpeakerKit**: `modelDir` is the folder that holds `speaker_segmenter`, `speaker_embedder` and `speaker_clusterer`, passed as `--model-path`.
- Models are never downloaded by this extension, and a run cannot download: the network is denied.

## Usage

Create a definition per engine and model. For speakrs, after downloading its models once into a folder:

```sh
swamp behavior create @josh/voice-separator/separator separator \
  --global-arg engine=speakrs \
  --global-arg binary=~/.local/share/voice/speakrs/bin/speakrs \
  --global-arg modelDir=~/.local/share/voice/speakrs/models \
  --global-arg modelSha256=<the pin, below> \
  --global-arg maxVoices=8
swamp behavior run separator separate \
  --input wavPath="$HOME/Library/Application Support/hex/meetings/<id>/system.wav" \
  --input key=<id> \
  --input firstArrivalUs=<first_arrival_us from the meeting's manifest.json>
```

### Global arguments

| Argument | Meaning |
| --- | --- |
| `engine` | One of the engines above. |
| `binary` | The engine's command; for sherpa-onnx the Python interpreter. A leading `~/` is the home directory. |
| `environment`, `extraArgs` | Environment variables and extra arguments for the engine. |
| `modelDir`, `modelSha256` | The model folder (or file) and its pin. |
| `maxVoices` | Most voices a split may have (default 8). An engine that finds more fails the run. FluidAudio is told to stop at this many. |
| `clusteringThreshold` | The engine's clustering distance, for FluidAudio, sherpa-onnx and SpeakerKit. |
| `timeoutMs` | Limit for one run, default 30 minutes. |
| `llmPolicy` | `idle` (default) or `unloaded`; see the first check below. |
| `lmsBinary` | LM Studio's `lms` command, default `~/.lmstudio/bin/lms`. |

### The model pin

`modelSha256` is the SHA-256 of a manifest with one line per file, `<sha256 of the file>  <path under modelDir>`, sorted by path, each line ending in a newline. Hidden files and folders (names starting with a dot) are left out, because they hold download bookkeeping, not weights. From the model folder:

```sh
find . -type f ! -path '*/.*' | sed 's|^\./||' | LC_ALL=C sort \
  | while IFS= read -r f; do shasum -a 256 "$f"; done | shasum -a 256
```

## Records

Inspect the arguments and stored fields of the type:

```sh
swamp behavior type describe @josh/voice-separator/separator --json
```

| Method | Kind | Arguments | Record |
| --- | --- | --- | --- |
| `separate` | `action` | `wavPath`, `key`, `firstArrivalUs` | `split-<key>` |

`split-<key>` holds:

- `key`, `engine`, and `modelSha256`, the pin the model matched when the definition was made.
- `segments`: `start_ms`, `end_ms` and `voice`, on the WAV's own clock, in time order. Segments of different voices may overlap.
- `voiceCount` and `voices`: for each voice its `speech_ms` and number of `segments`.
- `wallMs`, and `peakMemoryBytes` and `maxResidentBytes` from `/usr/bin/time -l`, or null if not measurable. Core ML engines report a peak memory footprint far above their resident size.
- `audio`: the WAV's `path`, `sampleRate`, `channels`, `bitsPerSample`, `sampleCount`, `durationMs`, and the `firstArrivalUs` you passed, or null.
- `networkDenied` (always true) and `llmPolicy`.

The record is kept forever, in a repository that outlives the audio. A method that fails (an engine error, a split over `maxVoices`, a timeout) writes nothing.

## Pre-flight checks

Each runs before `separate` without the workflow asking, and `--skip-check <name>` skips one.

- **`local-llm-idle`** reads `lms ps --json`. With `llmPolicy: idle` it refuses while any loaded model's `status` is not `idle` or its `queued` count is above 0, or reports no status. With `unloaded` it refuses while any model is loaded. It fails closed: if `lms` cannot be run or read, the check fails.
- **`model-pinned`** hashes `modelDir` and compares it with `modelSha256`.
- **`audio-present`** reads `wavPath` from the call and checks that the file exists, is a WAV, and says 16 kHz, mono, 32-bit float (the format Hex records). Only the header is read.

## Development

From this directory, on a fresh checkout, initialize the local Swamp repository once:

```sh
swamp repo init --tool none
```

```sh
deno task check
deno task lint
deno task fmt:check
deno task test
swamp extension fmt manifest.yaml --check --json
swamp extension quality manifest.yaml --json
```

The tests mock the engine process and `lms`; the `local-llm-idle` tests run a small fake `lms` script. No test starts an engine or touches a real recording.
