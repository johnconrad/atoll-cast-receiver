// Streams an MP3 in pieces: a playlist (HLS) of 10-second parts of the same
// file, instead of the whole file at once. Some Nest speakers stop playing
// plain files after an episode or two, until they're restarted; pieces still
// play on them.
//
// listOfPieces reads a few small parts of the file and gives back the
// playlist's text. It throws when the file can't be cut up reliably, or when
// the device or the file's host won't let this page read it: then the plain
// file is the one to play.
(function (root) {
  const PIECE_SECONDS = 10;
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

  function saysItVaries(bytes, frame) {
    const text = String.fromCharCode.apply(null, bytes.subarray(frame.index, frame.index + 200));
    return text.indexOf('Xing') >= 0 || text.indexOf('VBRI') >= 0;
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

  async function cut(address) {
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
    if (saysItVaries(bytes, frame)) throw new Error('a varying bitrate');

    // A place in time is a place in the file only if the bitrate never changes.
    const start = tag + frame.index;
    await Promise.all(SPOTS.map(async (spot) => {
      const part = await read(url, start + Math.floor((head.total - start) * spot), 8192);
      const there = firstFrame(part.bytes);
      if (!there || there.kbps !== frame.kbps || there.hz !== frame.hz) throw new Error('a varying bitrate');
    }));

    const frames = Math.round(PIECE_SECONDS * frame.hz / frame.samples);
    const seconds = frames * frame.samples / frame.hz;
    const at = (piece) => start + Math.floor(piece * frames * frame.size);
    const lines = ['#EXTM3U', '#EXT-X-VERSION:4', `#EXT-X-TARGETDURATION:${Math.ceil(seconds)}`, '#EXT-X-PLAYLIST-TYPE:VOD'];
    for (let piece = 0; at(piece) < head.total; piece++) {
      const length = Math.min(at(piece + 1), head.total) - at(piece);
      const lasts = Math.min(seconds, length / (frame.kbps * 125));
      lines.push(`#EXTINF:${lasts.toFixed(5)},`, `#EXT-X-BYTERANGE:${length}@${at(piece)}`, url);
    }
    lines.push('#EXT-X-ENDLIST', '');
    return lines.join('\n');
  }

  async function listOfPieces(address) {
    // A Nest Mini's engine isn't a browser's: it has no AbortController.
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('the host is slow')), PATIENCE_MS);
    });
    try {
      return await Promise.race([cut(address), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  root.listOfPieces = listOfPieces;
})(typeof window === 'undefined' ? globalThis : window);
