// Shared Web Crypto helpers for the Cloudflare Worker server layer.

const encoder = new TextEncoder();

export const sha256Hex = async (
  input: string,
  byteLength?: number,
): Promise<string> => {
  const buf = await crypto.subtle.digest('SHA-256', encoder.encode(input));
  const bytes = new Uint8Array(buf);
  const slice = byteLength ? bytes.slice(0, byteLength) : bytes;
  return [...slice].map((b) => b.toString(16).padStart(2, '0')).join('');
};

export const toBase64Url = (bytes: Uint8Array): string => {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export const fromBase64Url = (raw: string): Uint8Array => {
  const padded = raw
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(raw.length / 4) * 4, '=');
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
