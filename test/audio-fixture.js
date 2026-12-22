// Real media decoding and timing, independent of the local Kokoro installation.
export function tone({text}, duration = 4) {
  const rate = 24000;
  const pcm = Buffer.alloc(44 + rate * 2 * duration);
  pcm.write('RIFF'); pcm.writeUInt32LE(pcm.length - 8,4); pcm.write('WAVEfmt ',8);
  pcm.writeUInt32LE(16,16); pcm.writeUInt16LE(1,20); pcm.writeUInt16LE(1,22);
  pcm.writeUInt32LE(rate,24); pcm.writeUInt32LE(rate * 2,28); pcm.writeUInt16LE(2,32);
  pcm.writeUInt16LE(16,34); pcm.write('data',36); pcm.writeUInt32LE(pcm.length - 44,40);
  for (let i=0;i<rate*duration;i++) pcm.writeInt16LE(Math.round(2000*Math.sin(i*2*Math.PI*180/rate)),44+2*i);
  const words = text.split(' ').map((_,index,all) => ({index,start:index*duration/all.length,end:(index+1)*duration/all.length}));
  return {duration,words,audio:pcm.toString('base64')};
}
