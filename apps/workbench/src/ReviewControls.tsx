import { Fragment, useSyncExternalStore } from 'react';
import {
  revisions,
  scenarios,
  type DrakonPlan,
  type Edition,
  type Scenario,
} from './drakon/review.js';
import type { ReviewView } from './plan-view.js';
import type { WorkbenchSession } from './session.js';

const change: Record<Edition, string> = {
  Before: 'Show every successful response.',
  Guarded: 'Cancelled? Discard A if another map opened.',
  Inverted: 'Current? Swap Yes and No to keep the same outcomes.',
};
const facts: Record<Scenario, string> = {
  Late: 'Load A, open B, then receive A.',
  Current: 'Load A and receive it while A is still current.',
  Retry: 'The first load fails. Wait, then try A again.',
};

export function FollowAddress({
  session,
  plan,
  onFocused,
}: {
  session: WorkbenchSession;
  plan: DrakonPlan;
  onFocused: (width: number) => void;
}) {
  const { interaction } = session.engine;
  const id = useSyncExternalStore(interaction.subscribe, () => {
    const ids = interaction.selection;
    return ids.length === 1 ? ids[0] : undefined;
  });
  const target = id && plan.algorithm.targets.get(id);
  return (
    <div className="follow-address" role="status">
      {id && target && (
        <button
          key={id}
          className="primary"
          onClick={() => {
            const width = session.follow(plan, id);
            if (width) {
              onFocused(width);
            }
          }}
        >
          Follow to {target.text}
        </button>
      )}
    </div>
  );
}

export function ReviewControls({
  source,
  session,
  onFocused,
}: {
  source: ReviewView;
  session: WorkbenchSession;
  onFocused: ((width: number) => void) | undefined;
}) {
  const { plan, trace } = source;
  const { branches, targets } = plan.algorithm;
  function read(id?: string) {
    const width = session.readPlan(plan, id);
    if (width) {
      onFocused?.(width);
    }
  }
  return (
    <div className="plan-actions review-actions">
      <fieldset>
        <legend>Source</legend>
        <div className="choices">
          {revisions.map((revision) => (
            <button
              key={revision}
              aria-pressed={revision === plan.revision}
              onClick={() => session.editPlan(plan, revision)}
            >
              {revision}
            </button>
          ))}
        </div>
        <p>{change[plan.revision]}</p>
      </fieldset>
      {/* Keep the edition buttons focused, but never carry a pending press
          on a document command across an installation. */}
      <Fragment key={plan.diagram.containerId}>
        <fieldset>
          <legend>Trace case</legend>
          <div className="choices">
            <button aria-pressed={!trace} onClick={() => session.review(plan, null)}>
              Off
            </button>
            {scenarios.map((scenario) => (
              <button
                key={scenario}
                aria-pressed={trace?.scenario === scenario}
                onClick={() => session.review(plan, scenario)}
              >
                {scenario}
              </button>
            ))}
          </div>
          {trace && (
            <p className="review-result" role="status">
              {facts[trace.scenario]} <strong>Visible map {trace.visible}</strong>
            </p>
          )}
        </fieldset>
        <div className="choices" role="group" aria-label="Sheet view">
          <button
            onClick={() => {
              const width = session.fitPlan(plan);
              if (width) {
                onFocused?.(width);
              }
            }}
          >
            Fit
          </button>
          <button onClick={() => read()}>Read</button>
        </div>
        {trace && (
          <ol key={trace.scenario} className="visits" aria-label="Visits">
            {trace.visits.map(({ id, text, answer, target }, i) => (
              <li key={i}>
                <button onClick={() => read(id)}>
                  {target ? 'Address to ' + text : text}
                  {answer && <strong>{answer}</strong>}
                </button>
              </li>
            ))}
          </ol>
        )}
        <p>Branch names point down. Addresses point up. A crossbar marks a return.</p>
        <fieldset>
          <legend>Branch names</legend>
          <div className="choices">
            {branches.map(({ id, text }) => (
              <button key={id} aria-label={'Branch ' + text} onClick={() => read(id)}>
                {text}
              </button>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend>Addresses</legend>
          <div className="choices">
            {[...targets].map(([id, target]) => (
              <button key={id} aria-label={'Address to ' + target.text} onClick={() => read(id)}>
                {target.text}
              </button>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend>Try an invalid edit</legend>
          <div className="choices">
            {(['Missing address', 'Unsupported loop'] as const).map((probe) => (
              <button key={probe} onClick={() => session.editPlan(plan, plan.revision, probe)}>
                {probe}
              </button>
            ))}
          </div>
        </fieldset>
      </Fragment>
    </div>
  );
}
