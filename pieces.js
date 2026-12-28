// Streams an MP3 in pieces: a playlist (HLS) of equal parts of the same file,
// each small enough for a speaker to take in, instead of the whole file at
// once. Some Nest speakers stop playing plain files after an episode or two,
// until they're restarted; pieces still play on them.
//
// The pieces are cut by size. Playing from one to the next needs no more than
// that; where each one falls in time matters for jumping, and is exact when
// the bitrate is steady and an estimate when it varies.
//
// listOfPieces reads a few small parts of the file and gives back the
// playlist's text. It throws when the file isn't an MP3 it can cut, or when
// the device or the file's host won't let this page read it: then the plain
// file is the one to play.
(function (root) {
  const PIECE_BYTES = 256 * 1024;
  const PATIENCE_MS = 5000;
  const SPOTS = [0.2, 0.4, 0.6, 0.8, 0.95];

  // In kbps, by the header's bitrate number (0 is "free", which has no length).
  const MPEG1_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
  const MPEG2_KBPS = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

  /** The MP3 frame whose header is at `i`, or null if there's none. */
  function frameAt(bytes, i) {
    if (i + 4 > bytes.length || bytes[i] !== 0xff || (bytes[i + 1] & 0xe6) !== 0xe2) return null;
    const version = (bytes[i + 1] >> 3) & 3; // 3: MPEG-1, 2: MPEG-2, 0: MPEG-2.5
    const rate = (bytes[i + 2] >> 2) & 3;
    const kbps = (version === 3 ? MPEG1_KBPS : MPEG2_KBPS)[bytes[i + 2] >> 4];
    if (version === 1 || rate === 3 || !kbps) return null;
    const hz = [44100, 48000, 32000][rate] / (version === 3 ? 1 : version === 2 ? 2 : 4);
    const samples = version === 3 ? 1152 : 576;
    const size = (samples / 8) * kbps * 1000 / hz; // on average: padding evens it out
    return { index: i, kbps, hz, samples, size, length: Math.floor(size) + ((bytes[i + 2] >> 1) & 1) };
  }

  /** The first frame followed by two more like it, so that chance bytes don't count. */
  function firstFrame(bytes) {
    for (let i = 0; i < bytes.length; i++) {
      const one = frameAt(bytes, i);
      const two = one && frameAt(bytes, i + one.length);
      const three = two && frameAt(bytes, i + one.length + two.length);
      if (three && one.hz === two.hz && two.hz === three.hz) return one;
    }
    return null;
  }

  /** Where the audio starts: after the ID3 tag, which can hold a large picture. */
  function endOfTag(b) {
    if (b[0] !== 0x49 || b[1] !== 0x44 || b[2] !== 0x33) return 0;
    return 10 + ((b[6] & 127) << 21) + ((b[7] & 127) << 14) + ((b[8] & 127) << 7) + (b[9] & 127);
  }

  /**
   * What the first frame says about the file, when its encoder wrote that
   * there: whether the bitrate varies, how many frames there are, and how far
   * into the file each hundredth of the time is, in 256ths (`marks`).
   */
  function aboutTheFile(bytes, frame) {
    const text = String.fromCharCode.apply(null, bytes.subarray(frame.index, frame.index + 200));
    const number = (i) => ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) >>> 0;
    const vbri = text.indexOf('VBRI');
    if (vbri >= 0) return { varies: true, frames: number(frame.index + vbri + 14) };
    const at = Math.max(text.indexOf('Xing'), text.indexOf('Info'));
    if (at < 0) return {};
    let i = frame.index + at + 8;
    const has = bytes[i - 1];
    const about = { varies: text.indexOf('Xing') >= 0 };
    if (has & 1) { about.frames = number(i); i += 4; }
    if (has & 2) i += 4;
    if (has & 4) about.marks = Array.from(bytes.subarray(i, i + 100)).concat(256);
    return about;
  }

  /** The share of the time that has passed at a share of the file. */
  function shareOfTime(marks, share) {
    if (!marks) return share;
    let i = 0;
    while (i < 99 && marks[i + 1] <= share * 256) i++;
    const wide = marks[i + 1] - marks[i];
    return (i + (wide > 0 ? Math.min(1, Math.max(0, (share * 256 - marks[i]) / wide)) : 0)) / 100;
  }

  async function read(url, from, length) {
    const response = await fetch(url, { headers: { Range: `bytes=${from}-${from + length - 1}` } });
    if (response.status !== 206) {
      // The host may be sending the whole file: don't take it.
      if (response.body && response.body.cancel) response.body.cancel().catch(() => {});
      throw new Error(`asked for a part, got ${response.status}`);
    }
    const total = /\/(\d+)$/.exec(response.headers.get('Content-Range') || '');
    return { bytes: new Uint8Array(await response.arrayBuffer()), total: total && Number(total[1]), url: response.url || url };
  }

  async function cut(address, length) {
    const head = await read(address, 0, 65536);
    if (!head.total) throw new Error("the file's size isn't known");
    // Where the redirects ended, so that every piece is of the same file.
    const url = head.url;
    const tag = endOfTag(head.bytes);
    const bytes = tag + 8192 <= head.bytes.length
      ? head.bytes.subarray(tag)
      : (await read(url, tag, 8192)).bytes;
    const frame = firstFrame(bytes);
    if (!frame) throw new Error('not an MP3');
    const start = tag + frame.index;
    const size = head.total - start;

    const spots = await Promise.all(SPOTS.map(async (spot) => {
      const part = await read(url, start + Math.floor(size * spot), 8192);
      const there = firstFrame(part.bytes);
      if (!there) throw new Error('not an MP3 all through');
      if (there.hz !== frame.hz) throw new Error('the sample rate changes');
      return there.kbps;
    }));

    const about = aboutTheFile(bytes, frame);
    const steady = !about.varies && spots.every((kbps) => kbps === frame.kbps);
    const average = spots.reduce((sum, kbps) => sum + kbps, 0) / spots.length;
    // The best answer there is: counted by the encoder, told by the app, or
    // worked out from the places read above.
    const seconds = steady ? size / (frame.kbps * 125)
      : about.frames ? about.frames * frame.samples / frame.hz
      : length > 0 ? length
      : size / (average * 125);
    const time = (byte) => seconds * (steady ? byte / size : shareOfTime(about.marks, byte / size));

    // On a frame where the bitrate is steady. Where it varies, a frame may be
    // cut in two: the player puts it together again.
    const piece = steady ? Math.floor(PIECE_BYTES / frame.size) * frame.size : PIECE_BYTES;
    const lines = [];
    let longest = 0;
    for (let i = 0; Math.floor(i * piece) < size; i++) {
      const from = Math.floor(i * piece);
      const to = Math.min(Math.floor((i + 1) * piece), size);
      const lasts = Math.max(0.01, time(to) - time(from));
      longest = Math.max(longest, lasts);
      lines.push(`#EXTINF:${lasts.toFixed(5)},`, `#EXT-X-BYTERANGE:${to - from}@${start + from}`, url);
    }
    return ['#EXTM3U', '#EXT-X-VERSION:4', `#EXT-X-TARGETDURATION:${Math.ceil(longest)}`, '#EXT-X-PLAYLIST-TYPE:VOD', ...lines, '#EXT-X-ENDLIST', ''].join('\n');
  }

  /** `length`: how long the episode is in seconds, as far as the app knows. */
  async function listOfPieces(address, length) {
    // A Nest Mini's engine isn't a browser's: it has no AbortController.
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('the host is slow')), PATIENCE_MS);
    });
    try {
      return await Promise.race([cut(address, length), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  root.listOfPieces = listOfPieces;
})(typeof window === 'undefined' ? globalThis : window);
