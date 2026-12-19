type BeginFrame = { source_id: number; sequence_number: number };

interface Event {
  name: string;
  pid: number;
  tid: number;
  ph: string;
  ts: number;
  dur?: number;
  args: {
    id?: string;
    data?: { frame?: string };
    begin_frame_id?: BeginFrame | number;
    animation_frame_timing_info?: { begin_frame_id?: BeginFrame };
    main_frame_pipeline?: {
      main_frame_id: string;
      last_begin_frame_id_during_first_draw?: BeginFrame;
    };
    frameSeqId?: number;
    layerTreeId?: number;
    frame_reporter?: {
      frame_source: number;
      frame_sequence: number;
      layer_tree_host_id: number;
      state: string;
      has_missing_content: boolean;
    };
  };
}

interface Frame {
  frameId: number;
  selectable: boolean;
}

function one<T>(matches: T[], name: string): T {
  if (matches.length !== 1) {
    throw new Error(`Expected one ${name}, found ${matches.length}.`);
  }
  return matches[0]!;
}

function contains(event: Event, time: number) {
  return event.ts <= time && time < event.ts + (event.dur ?? 0);
}

/** One main frame and one WebGL surface per fresh page. All trace times are monotonic µs. */
export function measurePresentation(
  events: readonly Event[],
  frames: readonly Frame[],
  dataLoss: boolean,
  limitMs = 250,
) {
  try {
    if (dataLoss) {
      throw new Error('Chromium reported lost trace events.');
    }
    const start = one(
      events.filter((e) => e.name === 'open/start' && e.ph === 'I'),
      'handoff',
    );
    const renderer = events.filter((e) => e.pid === start.pid);
    const main = renderer.filter((e) => e.tid === start.tid);
    const mark = (name: string) =>
      one(
        main.filter((e) => e.name === name && e.ph === 'I'),
        name,
      ).ts;
    const end = mark('open/end');
    const samples = frames.map(({ frameId, selectable }) => {
      const active = mark('open/frame/' + frameId);
      const during = (name: string) =>
        one(
          main.filter((e) => e.name === name && e.ph === 'X' && contains(e, active)),
          name,
        );
      const callback = during('FireAnimationFrame');
      const surface = callback.args.data?.frame;
      const task = during('ProxyMain::BeginMainFrame');
      one(
        main.filter(
          (e) =>
            e.name === 'DrawingBuffer::prepareMailbox' && e.ts >= active && contains(task, e.ts),
        ),
        'WebGL mailbox',
      );
      const animation = one(
        main.filter(
          (e) =>
            e.name === 'AnimationFrame' &&
            e.ph === 'b' &&
            e.args.animation_frame_timing_info?.begin_frame_id?.sequence_number ===
              task.args.begin_frame_id &&
            e.ts <= active,
        ),
        'animation',
      );
      const begin = animation.args.animation_frame_timing_info?.begin_frame_id;
      const animationId = animation.args.id;
      if (
        !surface ||
        !animationId ||
        !begin ||
        !Number.isSafeInteger(begin.source_id) ||
        !Number.isSafeInteger(begin.sequence_number)
      ) {
        throw new Error('Missing frame identifiers.');
      }
      // If the main thread missed a vsync, the compositor submits on a
      // later BeginFrame. Link the first draw via the full 64-bit main ID.
      const mainId = task.args.main_frame_pipeline?.main_frame_id;
      const submission = one(
        renderer.filter(
          (e) =>
            e.name === 'MainFrame.Draw' &&
            e.ph === 'X' &&
            e.args.main_frame_pipeline?.main_frame_id === mainId,
        ),
        'first draw',
      );
      const sent = submission.args.main_frame_pipeline?.last_begin_frame_id_during_first_draw;
      if (
        !mainId ||
        !sent ||
        sent.source_id !== begin.source_id ||
        !Number.isSafeInteger(sent.sequence_number) ||
        sent.sequence_number < begin.sequence_number
      ) {
        throw new Error('Unlinked compositor submission.');
      }
      const { source_id: source, sequence_number: sequence } = sent;
      const draw = one(
        renderer.filter(
          (e) =>
            e.name === 'DrawFrame' &&
            e.args.frameSeqId === sequence &&
            e.tid === submission.tid &&
            contains(submission, e.ts) &&
            e.ts >= active,
        ),
        'compositor draw',
      );
      const layer = draw.args.layerTreeId;
      if (!Number.isSafeInteger(layer)) {
        throw new Error('Missing layer tree.');
      }
      for (const number of new Set([begin.sequence_number, sequence])) {
        one(
          renderer.filter((e) => {
            const report = e.args.frame_reporter;
            return (
              e.name === 'PipelineReporter' &&
              e.ph === 'b' &&
              report &&
              report.frame_source === source &&
              report.frame_sequence === number &&
              report.layer_tree_host_id === layer &&
              report.state === 'STATE_PRESENTED_ALL' &&
              report.has_missing_content === false
            );
          }),
          'complete presentation',
        );
      }
      // A browser can acknowledge multiple animations on the next display update.
      // Match the exact animation and its own fully presented compositor frame.
      const display = one(
        main.filter((e) => {
          const frame = e.args.begin_frame_id;
          return (
            e.name === 'AnimationFrame::Presentation' &&
            e.ph === 'n' &&
            e.args.id === animationId &&
            typeof frame === 'object' &&
            frame.source_id === source &&
            frame.sequence_number === sequence
          );
        }),
        'presentation',
      ).ts;
      one(
        events.filter((e) => e.name === 'Display::FrameDisplayed' && e.ts === display),
        'display feedback',
      );
      // Viz can present a submitted CompositorFrame before the renderer
      // compositor thread finishes MainFrame.Draw and records DrawFrame.
      if (!(
        callback.ts >= start.ts &&
        contains(task, callback.ts) &&
        submission.ts >= active &&
        display >= submission.ts &&
        display < end
      )) {
        throw new Error('Incomplete presentation interval.');
      }
      return {
        frameId,
        selectable,
        callbackStart: callback.ts,
        active,
        display,
        surface,
        animationId,
        mainId,
        scheduled: begin.sequence_number,
        source,
        sequence,
        layer,
      };
    });
    const intervals = samples.map((s, i) => {
      const next = samples[i + 1];
      // The next draw commits its targets inside the callback, before
      // onFrame marks them. Only the time before that callback is certain.
      const activeUntil = next?.callbackStart ?? end;
      const visibleUntil = next?.display ?? end;
      if (
        s.active >= activeUntil ||
        s.display > visibleUntil ||
        s.surface !== samples[0]!.surface ||
        s.layer !== samples[0]!.layer
      ) {
        throw new Error('Surface or frame order changed.');
      }
      return { ...s, activeUntil, visibleUntil };
    });
    const first = intervals.find(
      (s, i) =>
        s.selectable && s.display < s.visibleUntil && s.display < (intervals[i + 1]?.active ?? end),
    );
    if (!first) {
      throw new Error('No confirmed overlap of visibility and CPU picking.');
    }
    if (first.display >= first.activeUntil) {
      return {
        t0: start.ts,
        intervals,
        status: 'unverified',
        reason: 'Display during an unobserved target change.',
      };
    }
    const durationMs = (first.display - start.ts) / 1000;
    return {
      t0: start.ts,
      intervals,
      frameId: first.frameId,
      t1: first.display,
      durationMs,
      status: durationMs > 0 && durationMs < limitMs ? 'pass' : 'fail',
    };
  } catch (error) {
    return { status: 'unverified', reason: String(error) };
  }
}
