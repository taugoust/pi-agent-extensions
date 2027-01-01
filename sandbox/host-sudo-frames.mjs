// Frames between the jailed sudo relay client and Pi: a type byte, a 32-bit length, data.
export const REQUEST = 1; // client: JSON { args, cwd, env }
export const STDIN = 2;
export const STDIN_END = 3;
export const STDOUT = 4;
export const STDERR = 5;
export const EXIT = 6; // server: JSON { code, signal }
export const REFUSED = 7; // server: text for stderr

/**
 * @param {number} type
 * @param {string | Buffer} [data]
 */
export function frame(type, data = Buffer.alloc(0)) {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const head = Buffer.alloc(5);
  head.writeUInt8(type, 0);
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

/**
 * Calls onFrame(type, data) for each whole frame in the chunks it is fed, and onOversize
 * instead once a frame claims more than max bytes.
 * @param {number} max
 * @param {() => void} onOversize
 * @param {(type: number, data: Buffer) => void} onFrame
 */
export function frameReader(max, onOversize, onFrame) {
  let pending = Buffer.alloc(0);
  let broken = false;
  return (chunk) => {
    if (broken) return;
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 5) {
      const length = pending.readUInt32BE(1);
      if (length > max) {
        broken = true;
        return onOversize();
      }
      if (pending.length < 5 + length) return;
      const type = pending.readUInt8(0);
      const data = pending.subarray(5, 5 + length);
      pending = pending.subarray(5 + length);
      onFrame(type, data);
    }
  };
}
