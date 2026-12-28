# WAV Encoder

A small browser utility for converting a Web Audio API `AudioBuffer` into a
16-bit PCM WAV file. It exports the encoder and a browser download helper as
native ES modules.

## Features

- Encodes mono or multichannel `AudioBuffer` objects
- Writes a standard RIFF/WAVE header
- Uses interleaved signed 16-bit PCM samples
- Creates a downloadable `Blob` with the `audio/wav` MIME type
- Preserves the `AudioBuffer` sample rate and channel count
- Clamps and converts floating-point samples to the 16-bit range

## Requirements

- A browser with Web Audio API, `Blob`, `AudioBuffer`, `URL.createObjectURL`,
  and `DataView` support
- ES module support

## Installation

Run in terminal:
```
npm install cncaudio-proccesor 
```

## API

### `encodeAudioBufferToWav(audioBuffer)`

Encodes an `AudioBuffer` as a 16-bit little-endian PCM WAV `Blob`.

```js
import { encodeAudioBufferToWav } from "./wav-encoder.js";

const audioContext = new AudioContext();
const response = await fetch("./audio.mp3");
const arrayBuffer = await response.arrayBuffer();
const audioBuffer = await audioContext.decodeAudioData(arrayBuffer);

const wavBlob = encodeAudioBufferToWav(audioBuffer);
```

**Parameters**

| Name | Type | Description |
| --- | --- | --- |
| `audioBuffer` | `AudioBuffer` | The decoded audio to encode |

**Returns**

`Blob` containing a complete RIFF/WAVE file with `type: "audio/wav"`.

### `triggerWavDownload(blob, filename)`

Starts a browser download and revokes the temporary object URL shortly
afterward.

```js
import {
  encodeAudioBufferToWav,
  triggerWavDownload,
} from "./wav-encoder.js";

const wavBlob = encodeAudioBufferToWav(audioBuffer);
triggerWavDownload(wavBlob, "recording.wav");
```

**Parameters**

| Name | Type | Description |
| --- | --- | --- |
| `blob` | `Blob` | A WAV or other downloadable blob |
| `filename` | `string` | Download filename, including `.wav` if desired |

**Returns**

`void`

## Complete Download Example

```js
import {
  encodeAudioBufferToWav,
  triggerWavDownload,
} from "./wav-encoder.js";

async function exportDecodedAudio(url) {
  const context = new AudioContext();
  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(`Failed to load audio: ${response.status}`);
  }

  const sourceData = await response.arrayBuffer();
  const audioBuffer = await context.decodeAudioData(sourceData);
  const wavBlob = encodeAudioBufferToWav(audioBuffer);

  triggerWavDownload(wavBlob, "export.wav");
  await context.close();
}
```

## WAV Format

The output is encoded as:

- RIFF container
- WAVE format
- PCM format code `1`
- 16 bits per sample
- 44-byte header
- Interleaved channel data
- Original `AudioBuffer.sampleRate`
- Original `numberOfChannels`

Floating-point samples are clamped to the range `[-1, 1]`. Negative values are
mapped through `-32768`, while positive values are mapped through `32767`.

## Browser Notes

- Call download helpers from a user interaction or as soon as possible after
  one. Some browsers restrict downloads triggered outside a user gesture.
- The function is synchronous and can use substantial memory for long or
  heavily multichannel recordings.
- `encodeAudioBufferToWav()` does not modify the source `AudioBuffer`.
- Decoded input formats and channel layouts are determined by the Web Audio
  implementation and its `decodeAudioData()` support.

## License

MIT
