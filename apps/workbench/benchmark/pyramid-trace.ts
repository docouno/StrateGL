interface Event {
  name: string;
  ts: number;
  dur?: number;
  pid: number;
  tid: number;
  ph: string;
  id2?: { local?: string };
  args?: {
    id?: string;
    begin_frame_id?: { sequence_number?: number; source_id?: number };
    frame_reporter?: {
      frame_source?: number;
      frame_sequence?: number;
      state: string;
      has_missing_content: boolean;
      checkerboarded_needs_raster: boolean;
      checkerboarded_needs_record: boolean;
    };
  };
}

function unique(events: readonly Event[], test: (item: Event) => boolean) {
  const found = events.filter(test);
  return found.length === 1 ? found[0] : undefined;
}

// A later paint, the next RAF or the first frame from another renderer can
// all appear after our mark. Follow the specific rendering update to Viz.
export function presentation(events: Event[], phase: string, frameId: number) {
  const start = unique(events, (item) => item.name === phase + ':start');
  const draw = unique(events, (item) => item.name === phase + ':draw:' + frameId);
  if (
    !start ||
    !draw ||
    !Number.isFinite(start.ts) ||
    !Number.isFinite(draw.ts) ||
    start.ts >= draw.ts ||
    !Number.isSafeInteger(draw.pid) ||
    !Number.isSafeInteger(draw.tid) ||
    draw.pid !== start.pid ||
    draw.tid !== start.tid
  ) {
    return null;
  }
  const main = events.filter((event) => event.pid === draw.pid && event.tid === draw.tid);
  const raf = unique(
    main,
    ({ name, ts, dur }) =>
      name === 'FireAnimationFrame' && ts <= draw.ts && ts + (dur ?? 0) >= draw.ts,
  );
  if (!raf) {
    return null;
  }
  const frame = unique(main, (event) => {
    const local = event.id2?.local;
    if (event.name !== 'AnimationFrame' || event.ph !== 'b' || !local || event.ts > draw.ts) {
      return false;
    }
    const end = main.find(
      (e) =>
        e.name === 'AnimationFrame' && e.ph === 'e' && e.id2?.local === local && e.ts >= event.ts,
    );
    return !!end && end.ts >= draw.ts;
  });
  const id = frame?.args?.id;
  if (!frame || typeof id !== 'string' || !id) {
    return null;
  }
  const shown = unique(
    main,
    (item) =>
      item.name === 'AnimationFrame::Presentation' &&
      item.args?.id === id &&
      item.id2?.local === frame.id2?.local &&
      item.ts > draw.ts,
  );
  const sequence = shown?.args?.begin_frame_id;
  // Two missing identifiers must never link unrelated frames.
  if (
    !shown ||
    !Number.isFinite(shown.ts) ||
    !sequence ||
    !Number.isSafeInteger(sequence.source_id) ||
    !Number.isSafeInteger(sequence.sequence_number)
  ) {
    return null;
  }
  // A forked or dropped report may coexist with a successful one. Use the
  // sequence at presentation, which can differ from the main-thread start.
  const compositor = unique(events, (item) => {
    const report = item.args?.frame_reporter;
    return (
      item.pid === draw.pid &&
      item.name === 'PipelineReporter' &&
      report?.state === 'STATE_PRESENTED_ALL' &&
      report.frame_source === sequence.source_id &&
      report.frame_sequence === sequence.sequence_number &&
      report.has_missing_content === false &&
      report.checkerboarded_needs_raster === false &&
      report.checkerboarded_needs_record === false
    );
  });
  if (!compositor) {
    return null;
  }
  return {
    elapsedMs: (shown.ts - start.ts) / 1000,
    startUs: start.ts,
    submittedUs: draw.ts,
    presentedUs: shown.ts,
    rendererPid: draw.pid,
    animationId: id,
    sequence,
  };
}

interface MemoryEvent {
  name: string;
  ts: number;
  pid: number;
  args?: { dumps?: { process_totals?: { peak_resident_set_size?: string } } };
}

// Chromium may reset its RSS high-water counter after each dump. Keep
// readings for the measured renderer inside each explicitly marked phase.
export function memoryWindow(events: MemoryEvent[], phase: string, dumpAttempts = 1) {
  const pid = events.find((e) => e.name === 'initial:start')?.pid;
  const mark = (suffix: string) =>
    events.find((e) => e.pid === pid && e.name === 'memory:' + phase + ':' + suffix)?.ts;
  const startUs = mark('start');
  const endUs = mark('end');
  if (startUs === undefined || endUs === undefined || endUs <= startUs) {
    throw new Error('Missing memory boundaries for ' + phase);
  }
  const lastRequest = dumpAttempts === 2 ? mark('retry') : startUs;
  if (lastRequest === undefined || lastRequest < startUs || lastRequest >= endUs) {
    throw new Error('Missing memory request boundary for ' + phase);
  }
  let confirmed = false;
  let rendererPeakRssBytes = 0;
  for (const event of events) {
    const peak = event.args?.dumps?.process_totals?.peak_resident_set_size;
    if (peak && event.pid === pid && event.ts >= startUs && event.ts <= endUs) {
      const bytes = parseInt(peak, 16);
      rendererPeakRssBytes = Math.max(rendererPeakRssBytes, bytes);
      confirmed ||= event.ts >= lastRequest && bytes > 0;
    }
  }
  if (!confirmed || !(rendererPeakRssBytes > 0)) {
    throw new Error('Missing renderer memory dump for ' + phase);
  }
  return { startUs, endUs, rendererPeakRssBytes };
}
