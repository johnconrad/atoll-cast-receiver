// node --test
const test = require('node:test');
const assert = require('node:assert');
// As on a Nest Mini, whose engine isn't a browser's.
delete globalThis.AbortController;
require('./pieces.js');

/** An MP3 at 44.1 kHz: one header for each bitrate asked for, and silence between. */
function mp3(kbpsOf, frames, { tag = 0, info } = {}) {
  const numbers = { 64: 5, 128: 9, 192: 11 };
  const parts = [];
  if (tag) parts.push(Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, (tag >> 21) & 127, (tag >> 14) & 127, (tag >> 7) & 127, tag & 127]), Buffer.alloc(tag)]));
  const starts = [];
  let place = tag ? tag + 10 : 0;
  let owed = 0;
  for (let i = 0; i < frames; i++) {
    const size = 144000 * kbpsOf(i) / 44100;
    owed += size - Math.floor(size);
    const pad = owed >= 1 ? 1 : 0;
    owed -= pad;
    const frame = Buffer.alloc(Math.floor(size) + pad);
    frame.set([0xff, 0xfb, (numbers[kbpsOf(i)] << 4) | (pad << 1), 0]);
    if (i === 0 && info) frame.write(info, 36);
    starts.push(place);
    place += frame.length;
    parts.push(frame);
  }
  return { file: Buffer.concat(parts), starts };
}

function serve(file, { whole = false } = {}) {
  globalThis.fetch = async (url, { headers }) => {
    if (whole) return new Response(file, { status: 200 });
    const [from, to] = /(\d+)-(\d+)/.exec(headers.Range).slice(1).map(Number);
    return new Response(file.subarray(from, to + 1), { status: 206, headers: { 'Content-Range': `bytes ${from}-${Math.min(to, file.length - 1)}/${file.length}` } });
  };
}

const pieces = (list) => [...list.matchAll(/#EXTINF:([\d.]+),\n#EXT-X-BYTERANGE:(\d+)@(\d+)\n(.+)/g)]
  .map(([, seconds, length, at, url]) => ({ seconds: Number(seconds), length: Number(length), at: Number(at), url }));

test('cuts a steady MP3 into pieces that start on a frame and cover the file', async () => {
  const { file, starts } = mp3(() => 128, 6000, { tag: 1000 });
  serve(file);
  const list = pieces(await listOfPieces('https://host/a.mp3'));
  const exact = new Set(starts);
  assert.equal(list[0].at, 1010);
  // Within a byte: encoders differ in which frame gets the padding.
  for (const piece of list) assert.ok([-1, 0, 1].some((off) => exact.has(piece.at + off)), `${piece.at}`);
  for (let i = 1; i < list.length; i++) assert.equal(list[i].at, list[i - 1].at + list[i - 1].length);
  assert.equal(list.at(-1).at + list.at(-1).length, file.length);
  const seconds = list.reduce((sum, piece) => sum + piece.seconds, 0);
  assert.ok(Math.abs(seconds - 6000 * 1152 / 44100) < 0.1, `${seconds}`);
  assert.ok(list.every((piece) => piece.url === 'https://host/a.mp3'));
});

test('finds the audio after a tag with a large picture', async () => {
  const { file } = mp3(() => 192, 3000, { tag: 300000 });
  serve(file);
  assert.equal(pieces(await listOfPieces('https://host/a.mp3'))[0].at, 300010);
});

test('takes a steady MP3 that says so in its first frame', async () => {
  const { file } = mp3(() => 128, 3000, { info: 'Info' });
  serve(file);
  assert.ok(pieces(await listOfPieces('https://host/a.mp3')).length > 5);
});

test('refuses a bitrate that varies, whether the file says so or not', async () => {
  serve(mp3(() => 128, 3000, { info: 'Xing' }).file);
  await assert.rejects(listOfPieces('https://host/a.mp3'), /varying/);
  serve(mp3((i) => (i < 1500 ? 128 : 64), 3000).file);
  await assert.rejects(listOfPieces('https://host/a.mp3'), /varying/);
});

test('refuses what is not an MP3, a host that ignores parts, and a read that is not allowed', async () => {
  serve(Buffer.alloc(200000, 'ftypM4A '));
  await assert.rejects(listOfPieces('https://host/a.m4a'), /not an MP3/);
  serve(mp3(() => 128, 3000).file, { whole: true });
  await assert.rejects(listOfPieces('https://host/a.mp3'), /got 200/);
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
  await assert.rejects(listOfPieces('https://host/a.mp3'), /Failed to fetch/);
});

test('gives up on a slow host', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  globalThis.fetch = () => new Promise(() => {});
  const list = listOfPieces('https://host/a.mp3');
  t.mock.timers.tick(5000);
  await assert.rejects(list, /slow/);
});
