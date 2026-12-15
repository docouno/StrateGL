type Execution = 'worker' | 'main';
type Failure = 'factory' | 'timeout' | 'recovery';

interface State {
  stage: string;
  execution: string;
  installation: number;
  reason?: string;
  at: number;
}

/** Verify the whole path, including any failed installation, outside the measured page. */
export function matchesTransport(
  { t0, states }: { t0: number; states: readonly State[] },
  { execution, failure }: { execution: Execution; failure?: Failure },
) {
  if (!Number.isFinite(t0)) {
    return false;
  }
  let index = 0;
  let installation = 1;
  let previous = t0;
  function take(stage: string, path: Execution, reason?: string) {
    const state = states[index++];
    if (
      !state ||
      state.installation !== installation ||
      state.stage !== stage ||
      state.execution !== path ||
      state.reason !== reason ||
      !Number.isFinite(state.at) ||
      state.at < previous
    ) {
      return false;
    }
    previous = state.at;
    return true;
  }

  // A delivery can be superseded before the first frame commits.
  function overview() {
    return states[index]?.stage !== 'overview' || take('overview', execution);
  }

  if (failure === 'recovery') {
    if (
      execution !== 'worker' ||
      !take('loading', 'worker') ||
      !overview() ||
      !take('failed', 'worker', 'Layout worker lost after transfer')
    ) {
      return false;
    }
    installation++;
  }
  if (failure === 'timeout') {
    if (
      execution !== 'main' ||
      !take('loading', 'worker') ||
      !take('loading', 'main', 'Layout worker startup timed out')
    ) {
      return false;
    }
    // The timer is armed before listener registration and the Worker loading
    // event. Use the pre-mount mark and allow one 0.1 ms Chromium clock tick.
    const elapsedUs = Math.round((states[1]!.at - t0) * 1000);
    if (elapsedUs < 1_000_000 - 100) {
      return false;
    }
  } else {
    if (failure === 'factory' && execution !== 'main') {
      return false;
    }
    const reason = execution === 'main' ? 'Layout worker unavailable' : undefined;
    if (!take('loading', execution, reason)) {
      return false;
    }
  }
  return overview() && take('ready', execution) && index === states.length;
}
