// What end-to-end drivers read and do through `window.__binary.inspector`
// (no secrets): render counts per card, the stores, and fake events fed to
// the usage store as the network process would send them.

import type { NetToRenderer } from '../../shared/protocol.ts';
import { pinnedUsageServer, onUsageMessage, usageByServer } from '../state/usage.ts';
import { subagentsOf } from '../state/subagents.ts';
import { inspected, inspectorVisible, savedWidth } from './inspector.tsx';
import { renders } from './renders.ts';
import { taskOutput, openTaskOutput } from './task-output.tsx';
import { shownSubagent } from './subagent-view.tsx';

export const inspectorDebug = {
  renders,
  inspected,
  visible: inspectorVisible,
  savedWidth,
  taskOutput,
  openTaskOutput,
  shownSubagent,
  subagentsOf,
  usageByServer,
  pinnedUsageServer,
  /** Feeds a message to the usage store as if the network process sent it. */
  feedUsage: (m: NetToRenderer) => onUsageMessage(m),
};
