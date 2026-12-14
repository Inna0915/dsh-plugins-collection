import React from 'react';

/**
 * Local status indicator. DSH's own StateDot is a private Client primitive;
 * this keeps the recents plugin independent from that package and honors the
 * same semantic colors / reduced-motion behavior.
 */
export function ActivityIndicator({ activity }) {
  if (!activity) return null;
  return (
    <span className="dsr-activity" role="img" aria-label={activity.label} title={activity.label}>
      <span className="dsr-state-dot" data-state={activity.state} aria-hidden="true" />
    </span>
  );
}
