/**
 * Lightweight standalone QR Code SVG generator (Byte mode, ECC Level M, Versions 1-10)
 * Zero external dependencies - works 100% offline.
 */
(function (global) {
  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      EXP[i] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  }

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return EXP[LOG[a] + LOG[b]];
  }

  function rsGenPoly(ecLen) {
    let poly = [1];
    for (let i = 0; i < ecLen; i++) {
      const next = new Array(poly.length + 1).fill(0);
      const factor = EXP[i];
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsEncode(data, ecLen) {
    const gen = rsGenPoly(ecLen);
    const out = new Uint8Array(ecLen);
    for (let i = 0; i < data.length; i++) {
      const factor = data[i] ^ out[0];
      for (let j = 0; j < ecLen - 1; j++) out[j] = out[j + 1];
      out[ecLen - 1] = 0;
      if (factor !== 0) {
        for (let j = 0; j < ecLen; j++) {
          out[j] ^= gfMul(gen[j + 1], factor);
        }
      }
    }
    return out;
  }

  // Version info for ECC Level M: [totalDataBytes, ecBytesPerBlock, numBlocksGroup1, dataBytesGroup1, numBlocksGroup2, dataBytesGroup2, alignCenters]
  const VERSIONS_M = {
    1:  [16,  10, 1, 16, 0, 0, []],
    2:  [28,  16, 1, 28, 0, 0, [6, 18]],
    3:  [44,  26, 1, 44, 0, 0, [6, 22]],
    4:  [64,  18, 2, 32, 0, 0, [6, 26]],
    5:  [86,  24, 2, 43, 0, 0, [6, 30]],
    6:  [108, 16, 4, 27, 0, 0, [6, 34]],
    7:  [124, 18, 4, 31, 0, 0, [6, 22, 38]],
    8:  [154, 22, 2, 38, 2, 39, [6, 24, 42]],
    9:  [182, 22, 3, 36, 2, 37, [6, 26, 46]],
    10: [216, 26, 4, 43, 1, 44, [6, 28, 50]],
  };

  function encodeQR(text) {
    const bytes = new TextEncoder().encode(text);
    let ver = 1;
    while (ver <= 10) {
      const cap = VERSIONS_M[ver][0];
      const headerBytes = ver >= 10 ? 3 : 2; // 4-bit mode + 8/16-bit len + 4-bit terminator
      if (bytes.length + headerBytes <= cap) break;
      ver++;
    }
    if (ver > 10) throw new Error('Text too long for QR');

    const [totalData, ecPerBlock, b1, d1, b2, d2, align] = VERSIONS_M[ver];
    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
    };

    // Byte mode = 0100
    pushBits(0b0100, 4);
    pushBits(bytes.length, ver >= 10 ? 16 : 8);
    for (const b of bytes) pushBits(b, 8);
    // Terminator
    const maxBits = totalData * 8;
    const term = Math.min(4, maxBits - bits.length);
    pushBits(0, term);
    while (bits.length % 8 !== 0) bits.push(0);

    const dataBytes = [];
    for (let i = 0; i < bits.length; i += 8) {
      let v = 0;
      for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
      dataBytes.push(v);
    }
    const pads = [0xec, 0x11];
    let pi = 0;
    while (dataBytes.length < totalData) {
      dataBytes.push(pads[pi++ % 2]);
    }

    // Split into blocks and compute RS ECC
    const dataBlocks = [];
    const ecBlocks = [];
    let offset = 0;
    for (let i = 0; i < b1; i++) {
      const blk = dataBytes.slice(offset, offset + d1);
      offset += d1;
      dataBlocks.push(blk);
      ecBlocks.push(rsEncode(blk, ecPerBlock));
    }
    for (let i = 0; i < b2; i++) {
      const blk = dataBytes.slice(offset, offset + d2);
      offset += d2;
      dataBlocks.push(blk);
      ecBlocks.push(rsEncode(blk, ecPerBlock));
    }

    // Interleave
    const codewords = [];
    const maxD = Math.max(d1, d2);
    for (let i = 0; i < maxD; i++) {
      for (const blk of dataBlocks) if (i < blk.length) codewords.push(blk[i]);
    }
    for (let i = 0; i < ecPerBlock; i++) {
      for (const ec of ecBlocks) codewords.push(ec[i]);
    }

    const size = ver * 4 + 17;
    const mat = Array.from({ length: size }, () => new Int8Array(size)); // 0=empty, 1=dark, -1=light
    const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

    const setMod = (r, c, dark, fn) => {
      if (r < 0 || r >= size || c < 0 || c >= size) return;
      mat[r][c] = dark ? 1 : -1;
      if (fn) isFunc[r][c] = 1;
    };

    const drawFinder = (r0, c0) => {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const r = r0 + dr, c = c0 + dc;
          if (r < 0 || r >= size || c < 0 || c >= size) continue;
          const dark =
            dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 &&
            (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
          setMod(r, c, dark, true);
        }
      }
    };

    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // Timing patterns
    for (let i = 8; i < size - 8; i++) {
      setMod(6, i, i % 2 === 0, true);
      setMod(i, 6, i % 2 === 0, true);
    }

    // Alignment patterns
    for (const r of align) {
      for (const c of align) {
        if (isFunc[r][c]) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
            setMod(r + dr, c + dc, dark, true);
          }
        }
      }
    }

    // Dark module & reserve format info
    setMod(size - 8, 8, true, true);
    for (let i = 0; i < 9; i++) {
      isFunc[8][i] = 1;
      isFunc[i][8] = 1;
    }
    for (let i = 0; i < 8; i++) {
      isFunc[8][size - 1 - i] = 1;
      isFunc[size - 1 - i][8] = 1;
    }
    // Reserve version info for ver >= 7
    if (ver >= 7) {
      let rem = ver;
      for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >> 11) * 0x1f25);
      const vBits = (ver << 12) | rem;
      for (let i = 0; i < 18; i++) {
        const bit = ((vBits >> i) & 1) === 1;
        const a = size - 11 + (i % 3);
        const b = Math.floor(i / 3);
        setMod(a, b, bit, true);
        setMod(b, a, bit, true);
      }
    }

    // Place data bits (mask 0: (r + c) % 2 === 0)
    const cwBits = [];
    for (const cw of codewords) {
      for (let i = 7; i >= 0; i--) cwBits.push((cw >> i) & 1);
    }

    // Evaluate all 8 masks and choose lowest penalty
    const masks = [
      (r, c) => (r + c) % 2 === 0,
      (r, c) => r % 2 === 0,
      (r, c) => c % 3 === 0,
      (r, c) => (r + c) % 3 === 0,
      (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
      (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
      (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
      (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
    ];

    function applyMask(maskIdx) {
      const m = mat.map((row) => Int8Array.from(row));
      let bi = 0;
      let upward = true;
      for (let right = size - 1; right >= 1; right -= 2) {
        if (right === 6) right = 5;
        for (let vert = 0; vert < size; vert++) {
          const r = upward ? size - 1 - vert : vert;
          for (let j = 0; j < 2; j++) {
            const c = right - j;
            if (!isFunc[r][c]) {
              let bit = bi < cwBits.length ? cwBits[bi++] : 0;
              if (masks[maskIdx](r, c)) bit ^= 1;
              m[r][c] = bit ? 1 : -1;
            }
          }
        }
        upward = !upward;
      }
      // Write format bits for ECC M (00) + maskIdx
      const fmtData = (0b00 << 3) | maskIdx;
      let rem = fmtData;
      for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
      const fmtBits = ((fmtData << 10) | rem) ^ 0x5412;
      const f = (i) => ((fmtBits >> i) & 1) ? 1 : -1;
      for (let i = 0; i <= 5; i++) m[8][i] = f(14 - i);
      m[8][7] = f(8);
      m[8][8] = f(7);
      m[7][8] = f(6);
      for (let i = 0; i <= 5; i++) m[5 - i][8] = f(5 - i);
      for (let i = 0; i <= 7; i++) m[8][size - 1 - i] = f(i);
      for (let i = 0; i <= 6; i++) m[size - 7 + i][8] = f(14 - i);
      return m;
    }

    function penalty(m) {
      let score = 0;
      for (let r = 0; r < size; r++) {
        let run = 1;
        for (let c = 1; c < size; c++) {
          if (m[r][c] === m[r][c - 1]) run++;
          else { if (run >= 5) score += run - 2; run = 1; }
        }
        if (run >= 5) score += run - 2;
      }
      for (let c = 0; c < size; c++) {
        let run = 1;
        for (let r = 1; r < size; r++) {
          if (m[r][c] === m[r - 1][c]) run++;
          else { if (run >= 5) score += run - 2; run = 1; }
        }
        if (run >= 5) score += run - 2;
      }
      for (let r = 0; r < size - 1; r++) {
        for (let c = 0; c < size - 1; c++) {
          const v = m[r][c];
          if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) score += 3;
        }
      }
      return score;
    }

    let bestM = null, bestScore = Infinity;
    for (let i = 0; i < 8; i++) {
      const m = applyMask(i);
      const sc = penalty(m);
      if (sc < bestScore) { bestScore = sc; bestM = m; }
    }
    return bestM;
  }

  function toSVG(text, pixelSize = 200) {
    const m = encodeQR(text);
    const n = m.length;
    const quiet = 3;
    const total = n + quiet * 2;
    let paths = '';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (m[r][c] === 1) {
          paths += `M${c + quiet},${r + quiet}h1v1h-1z`;
        }
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${pixelSize}" height="${pixelSize}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#ffffff"/><path d="${paths}" fill="#0f172a"/></svg>`;
  }

  global.MiniQR = { encodeQR, toSVG };
})(window);
