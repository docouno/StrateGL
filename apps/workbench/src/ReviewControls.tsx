import { useState, useSyncExternalStore } from 'react';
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

export function FollowAddress({ session, plan }: { session: WorkbenchSession; plan: DrakonPlan }) {
  const { interaction } = session.engine;
  const id = useSyncExternalStore(interaction.subscribe, () => {
    const ids = interaction.selection;
    return ids.length === 1 ? ids[0] : undefined;
  });
  const target = id && plan.algorithm.targets.get(id);
  return (
    <div className="follow-address" role="status">
      {id && target && (
        <button key={id} className="primary" onClick={() => session.follow(plan, id)}>
          Follow to {target.text}
        </button>
      )}
    </div>
  );
}

export function ReviewControls({
  source,
  session,
  disabled,
}: {
  disabled: boolean;
  source: ReviewView;
  session: WorkbenchSession;
}) {
  const { plan, trace } = source;
  const [restoreFocus, setRestoreFocus] = useState(false);
  const { branches, targets } = plan.algorithm;
  return (
    <fieldset
      key={plan.diagram.containerId}
      className="plan-actions review-actions"
      aria-label="Algorithm review"
      disabled={disabled}
    >
      <fieldset>
        <legend>Source</legend>
        <div className="choices">
          {revisions.map((revision) => (
            <button
              key={revision}
              aria-pressed={revision === plan.revision}
              autoFocus={restoreFocus && revision === plan.revision}
              onClick={(event) => {
                session.editPlan(plan, revision);
                setRestoreFocus(event.currentTarget.matches(':focus'));
              }}
            >
              {revision}
            </button>
          ))}
        </div>
        <p>{change[plan.revision]}</p>
      </fieldset>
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
        <button onClick={() => session.fitPlan(plan)}>Fit</button>
        <button onClick={() => session.readPlan(plan)}>Read</button>
      </div>
      {trace && (
        <ol key={trace.scenario} className="visits" aria-label="Visits">
          {trace.visits.map(({ id, text, answer, target }, i) => (
            <li key={i}>
              <button onClick={() => session.readPlan(plan, id)}>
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
            <button
              key={id}
              aria-label={'Branch ' + text}
              onClick={() => session.readPlan(plan, id)}
            >
              {text}
            </button>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend>Addresses</legend>
        <div className="choices">
          {[...targets].map(([id, target]) => (
            <button
              key={id}
              aria-label={'Address to ' + target.text}
              onClick={() => session.readPlan(plan, id)}
            >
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
    </fieldset>
  );
}
