const fs = require('fs');

/**
 * The real type of a file from its first bytes ("magic numbers"), not from the
 * name or the Content-Type the uploader claimed. Only the types we accept are
 * recognised; anything else is null.
 */
// MP4 brands of real videos (HEIC/AVIF photos also start with "ftyp").
const VIDEO_BRANDS = new Set(['isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ', 'M4VP', 'dash', 'mmp4', '3gp4', '3gp5', '3gp6', '3g2a', 'MSNV', 'XAVC']);
const SIGNATURES = [
  { mime: 'image/jpeg', test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/png', test: (b) => b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: 'image/gif', test: (b) => ['GIF87a', 'GIF89a'].includes(b.slice(0, 6).toString('latin1')) },
  { mime: 'image/webp', test: (b) => b.slice(0, 4).toString('latin1') === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WEBP' },
  { mime: 'application/pdf', test: (b) => b.slice(0, 5).toString('latin1') === '%PDF-' },
  // Videos (My Neighbour): MP4 / QuickTime ("ftyp" box) and WebM (EBML).
  { mime: 'video/quicktime', test: (b) => b.slice(4, 8).toString('latin1') === 'ftyp' && b.slice(8, 12).toString('latin1') === 'qt  ' },
  { mime: 'video/mp4', test: (b) => b.slice(4, 8).toString('latin1') === 'ftyp' && VIDEO_BRANDS.has(b.slice(8, 12).toString('latin1')) },
  { mime: 'video/webm', test: (b) => b.slice(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) },
];

const detectMime = (buffer) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  return SIGNATURES.find((signature) => signature.test(buffer))?.mime || null;
};

/** Reads just the start of a saved file to identify it. */
const detectFileMime = (filePath) => {
  const fd = fs.openSync(filePath, 'r');
  try {
    const head = Buffer.alloc(16);
    const read = fs.readSync(fd, head, 0, head.length, 0);
    return detectMime(head.subarray(0, read));
  } finally {
    fs.closeSync(fd);
  }
};

module.exports = { detectMime, detectFileMime };
