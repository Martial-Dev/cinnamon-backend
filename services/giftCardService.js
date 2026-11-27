const crypto = require("crypto");

// No 0/O, 1/I/L: codes get read aloud and typed from printed cards.
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 12; // 31^12 ≈ 7.9e17 combinations: not guessable.

const generateCode = () => {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i += 1) {
    code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  }
  return code;
};

/** Accepts any spacing, dashes or case a person might type. */
const normalizeCode = (input) =>
  String(input || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");

const formatCode = (code) => (code.match(/.{1,4}/g) || []).join("-");

const maskCode = (code) => `••••-••••-${code.slice(-4)}`;

/**
 * Identifies the image type from its first bytes. The browser-supplied
 * mimetype is not trusted.
 */
const detectImageType = (buffer) => {
  if (!buffer || buffer.length < 12) return null;
  if (buffer[0] === 0x89 && buffer.toString("ascii", 1, 4) === "PNG") return "image/png";
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
    return "image/webp";
  }
  return null;
};

module.exports = {
  CODE_ALPHABET,
  CODE_LENGTH,
  generateCode,
  normalizeCode,
  formatCode,
  maskCode,
  detectImageType,
};
