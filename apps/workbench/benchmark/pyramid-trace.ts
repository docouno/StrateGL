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
    begin_frame_id?: { sequence_number: number; source_id: number };
    frame_reporter?: {
      frame_source: number;
      frame_sequence: number;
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
  if (!start || !draw || start.ts >= draw.ts || draw.pid !== start.pid || draw.tid !== start.tid) {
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
  if (!frame || !id) {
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
  if (!shown || !sequence) {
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
