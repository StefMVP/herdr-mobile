// Binary framing for multiplexed WebSocket terminal channels: [uint32 LE id][payload].
export function encodeMuxFrame(id: number, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(4 + payload.length);
  new DataView(out.buffer).setUint32(0, id, true);
  out.set(payload, 4);
  return out;
}

export function decodeMuxFrame(buf: Uint8Array): { id: number; payload: Uint8Array } | null {
  if (buf.byteLength < 5) return null;
  const id = new DataView(buf.buffer, buf.byteOffset, 4).getUint32(0, true);
  return { id, payload: buf.subarray(4) };
}
