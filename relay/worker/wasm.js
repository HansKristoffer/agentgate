// The one place JavaScript and the wasm meet. `step(event, body, exec)` runs one step (relay/step.blood) and answers what
// it decided: `{state, effects, next, raw}`. `exec(query, args)` runs a statement and answers its rows as arrays.

const utf8 = new TextEncoder();
const text = new TextDecoder("utf-8", { ignoreBOM: true });
const NONE = new Uint8Array();
// Wasm memory never shrinks, and all objects of an isolate share its 128 MB. An instance that grew past this for one
// large body is not kept.
const KEEP_BYTES = 8 * 1024 * 1024;

export function load(module) {
  // Holds nothing between steps, so every object in the isolate shares one instance, and it can be dropped at any time.
  let instance;
  let run;
  let rows;
  let out;

  const memory = (at, length) => new Uint8Array(instance.exports.memory.buffer, at >>> 0, length >>> 0);
  const read = (at, length) => text.decode(memory(at, length));
  const imports = {
    env: {
      relay_sql: (q, qn, a, an) => (rows = pack(run(read(q, qn), unpack(memory(a, an))))).length,
      relay_rows: (at, n) => memory(at, n).set(rows),
      relay_out: (o, on, raw, rn) => {
        out = JSON.parse(read(o, on));
        out.raw = rn ? memory(raw, rn).slice() : NONE;
      },
    },
  };
  const put = (bytes) => {
    if (!bytes.length) return [0, 0];
    const at = instance.exports.blood_alloc(bytes.length, 16) >>> 0;
    if (!at) throw new Error("wasm memory is full");
    memory(at, bytes.length).set(bytes);
    return [at, bytes.length];
  };

  return function step(event, body, exec) {
    run = exec;
    rows = NONE;
    out = undefined;
    try {
      if (!instance) {
        instance = new WebAssembly.Instance(module, imports);
        instance.exports.__wasm_call_ctors?.();
      }
      const e = put(utf8.encode(JSON.stringify(event)));
      const b = put(typeof body === "string" ? utf8.encode(body) : (body ?? NONE));
      instance.exports.relay_step(...e, ...b);
      for (const [at, length] of [e, b]) if (at) instance.exports.blood_free(at, length);
      if (instance.exports.memory.buffer.byteLength > KEEP_BYTES) instance = undefined;
      if (!out) throw new Error("the step has no outcome");
      return out;
    } catch (error) {
      // A trap, or a statement that failed under it: the instance stopped halfway and is not used again.
      instance = undefined;
      throw error;
    } finally {
      run = undefined;
      rows = NONE;
    }
  };
}

// Values cross as sql.blood has them: a tag, then nothing (null), an f64, or a length and UTF-8.
function unpack(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const args = [];
  for (let at = 0; at < bytes.length;) {
    const tag = bytes[at++];
    if (tag === 1) {
      args.push(view.getFloat64(at, true));
      at += 8;
    } else {
      const length = view.getUint32(at, true);
      at += 4;
      args.push(text.decode(bytes.subarray(at, (at += length))));
    }
  }
  return args;
}
function pack(rows) {
  const values = rows.flat().map((v) => (typeof v === "string" ? utf8.encode(v) : v));
  const size = values.reduce((n, v) => n + (v === null ? 1 : typeof v === "number" ? 9 : 5 + v.length), 4);
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, rows.length, true);
  let at = 4;
  for (const v of values) {
    if (v === null) bytes[at++] = 0;
    else if (typeof v === "number") {
      bytes[at++] = 1;
      view.setFloat64(at, v, true);
      at += 8;
    } else {
      bytes[at++] = 2;
      view.setUint32(at, v.length, true);
      bytes.set(v, at + 4);
      at += 4 + v.length;
    }
  }
  return bytes;
}
