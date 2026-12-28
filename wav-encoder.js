/**
 * Encodes an AudioBuffer into a 16-bit PCM WAV Blob.
 * @param {AudioBuffer} audioBuffer
 * @returns {Blob}
 */
export function encodeAudioBufferToWav(audioBuffer) {
  const numChannels = audioBuffer.numberOfChannels;
  const sampleRate = audioBuffer.sampleRate;
  const bytesPerSample = 2; // 16-bit PCM
  const dataLength = audioBuffer.length * numChannels * bytesPerSample;
  const totalLength = dataLength + 44;
  const buffer = new ArrayBuffer(totalLength);
  const view = new DataView(buffer);

  let offset = 0;

  const writeString = (str) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset++, str.charCodeAt(i));
    }
  };

  const writeUint32 = (value) => {
    view.setUint32(offset, value, true);
    offset += 4;
  };

  const writeUint16 = (value) => {
    view.setUint16(offset, value, true);
    offset += 2;
  };

  // RIFF/WAVE header
  writeString("RIFF");
  writeUint32(totalLength - 8);
  writeString("WAVE");
  writeString("fmt ");
  writeUint32(16); // PCM chunk size
  writeUint16(1); // PCM format
  writeUint16(numChannels);
  writeUint32(sampleRate);
  writeUint32(sampleRate * numChannels * bytesPerSample);
  writeUint16(numChannels * bytesPerSample);
  writeUint16(16); // Bits per sample
  writeString("data");
  writeUint32(dataLength);

  // Interleave channels as signed 16-bit integers
  const channels = [];
  for (let ch = 0; ch < numChannels; ch++) {
    channels.push(audioBuffer.getChannelData(ch));
  }

  for (let i = 0; i < audioBuffer.length; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const sample = Math.max(-1, Math.min(1, channels[ch][i]));
      const int16 = sample < 0 ? sample * 32768 : sample * 32767;
      view.setInt16(offset, int16, true);
      offset += 2;
    }
  }

  return new Blob([buffer], { type: "audio/wav" });
}

/**
 * Triggers a browser download for a Blob.
 * @param {Blob} blob
 * @param {string} filename
 */
export function triggerWavDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 100);
}
