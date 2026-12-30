import { availableParallelism } from 'node:os';
import { createRequire } from 'node:module';

process.once('disconnect', () => process.exit(0));
const maxBytes = Number(process.argv[2]);
let sherpa;
try {
  sherpa = createRequire(import.meta.url)('sherpa-onnx-node');
} catch {
  process.exit(2);
}

const tts = new sherpa.OfflineTts({
  model: {
    vits: { model: 'model.onnx', lexicon: 'lexicon.txt', tokens: 'tokens.txt' },
    numThreads: Math.min(8, availableParallelism()), provider: 'cpu',
  },
  ruleFsts: 'phone.fst,date.fst,number.fst',
  maxNumSentences: 1,
});

// sherpa.writeWave writes a file. Encode mono PCM16 in memory so only --out retains speech.
process.on('message', text => {
  const { samples, sampleRate } = tts.generate({ text, generationConfig: { sid: 0, speed: 1 } });
  const length = samples.length * 2;
  if (!length || !sampleRate || length + 44 > maxBytes) {
    process.send('Neural voice returned empty or oversized audio');
    return;
  }
  const bytes = Buffer.alloc(44 + length);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(36 + length, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(length, 40);
  for (let i = 0; i < samples.length; i++) {
    bytes.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768))), 44 + i * 2);
  }
  process.send({ bytes, durationMs: samples.length * 1000 / sampleRate });
});
