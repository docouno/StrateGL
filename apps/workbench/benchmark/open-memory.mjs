// Inject only on separate memory replays, before creating the transport.
export function observeTransfers() {
  const owner = typeof window === 'undefined' ? self : Worker.prototype;
  const post = owner.postMessage;
  owner.postMessage = function (message, options) {
    const payload = message.delivery ?? message.input;
    if (!payload) {
      return post.call(this, message, options);
    }
    const transfer = Array.isArray(options) ? options : (options?.transfer ?? []);
    const seen = new Set();
    const buffers = new Set();
    let useful = 0;
    let index = 0;
    let codeUnits = 0;
    function visit(value, isIndex) {
      if (typeof value === 'string') {
        codeUnits += value.length;
      }
      if (!value || typeof value !== 'object' || seen.has(value)) {
        return;
      }
      seen.add(value);
      if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
        const buffer = value.buffer ?? value;
        useful += value.byteLength;
        if (isIndex && !buffers.has(buffer)) {
          index += buffer.byteLength;
        }
        buffers.add(buffer);
      } else if (value instanceof Map) {
        for (const [k, v] of value) {
          visit(k, isIndex);
          visit(v, isIndex);
        }
      } else if (Array.isArray(value)) {
        for (const item of value) {
          visit(item, isIndex);
        }
      } else {
        for (const key of Object.keys(value)) {
          visit(value[key], isIndex || key === 'overviewIndex' || key === 'index');
        }
      }
    }
    visit(payload, false);
    const dataBuffers = buffers.size;
    const bytes = (list) => list.reduce((sum, buffer) => sum + buffer.byteLength, 0);
    const dataBytes = bytes([...buffers]);
    const onlyDataBuffers = transfer.every((buffer) => buffers.has(buffer));
    visit(message, false);
    const backing = bytes([...buffers]);
    const transferred = bytes(transfer);
    const record = {
      phase: payload.phase ?? 'input',
      useful,
      dataBuffers,
      dataBytes,
      onlyDataBuffers,
      copied: backing - transferred,
      backing,
      index,
      objects: seen.size,
      codeUnits,
      buffers: buffers.size,
      transferCount: transfer.length,
      transferred,
    };
    post.call(this, message, options);
    record.detached = transfer.filter((buffer) => buffer.detached).length;
    console.info('buffers ' + JSON.stringify(record));
  };
}

// Simulate a Worker loss only after ownership transfer, without corrupting
// a timing series or modifying the public graph contract.
export function loseFirstWorker() {
  const Native = Worker;
  let lost = false;
  window.Worker = class extends Native {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', (event) => {
        if (!lost && event.data?.delivery?.phase === 'complete') {
          lost = true;
          event.stopImmediatePropagation();
          // Yield briefly so the worker's console transfer record flushes before termination.
          setTimeout(() => {
            this.terminate();
            this.dispatchEvent(new ErrorEvent('error', { message: 'Interrupted delivery' }));
          }, 25);
        }
      });
    }
  };
}

export async function sampleHeap(session, samples) {
  const sizes = await session.send('Runtime.getHeapUsage');
  const { result } = await session.send('Runtime.evaluate', {
    expression: '({ phase: window.phase ?? "input", at: performance.now() })',
    returnByValue: true,
  });
  samples.push({ ...result.value, ...sizes });
}

export function processPeaks(events) {
  const renderer = events.find((e) => e.name === 'open/start')?.pid;
  return events.flatMap(({ args, pid, ts }) => {
    const peak = args.dumps?.process_totals?.peak_resident_set_size;
    if (!peak) {
      return [];
    }
    const name = events.find((e) => e.pid === pid && e.name === 'process_name')?.args.name;
    return [{ pid, name, page: pid === renderer, ts, bytes: Number.parseInt(peak, 16) }];
  });
}
