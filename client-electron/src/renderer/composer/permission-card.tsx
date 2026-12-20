// Permission requests, pinned above the message box: what the tool wants
// to do, and Allow / Always Allow (when Claude Code suggests rules) / Deny.

import { tr } from '../../shared/i18n.ts';
import type { PermissionRequest } from '../../shared/wire.ts';
import type { SessionController } from '../state/session.ts';
import { toolSummary, toolTitle } from '../transcript/tool-info.ts';

function inputText(req: PermissionRequest): string {
  const o = req.input as Record<string, unknown> | undefined;
  if (req.toolName === 'Bash' && typeof o?.command === 'string') return '$ ' + o.command;
  if (o && typeof o === 'object') return JSON.stringify(o, null, 2);
  return String(req.input ?? '');
}

export function PermissionCards({ ctl }: { ctl: SessionController }) {
  const list = ctl.permissions.value;
  if (!list.length) return null;
  return (
    <div class="permissions">
      {list.map((req) => (
        <div class="perm-card" key={req.id}>
          <div class="perm-head">
            <span class="perm-icon" />
            <span class="perm-title">{req.title || tr('Allow {0}?', req.displayName || toolTitle(req.toolName))}</span>
          </div>
          {req.description && <div class="perm-desc">{req.description}</div>}
          <div class="perm-summary">{toolSummary(req.toolName, req.input, ctl.summary.value?.cwd)}</div>
          <pre class="perm-input">{inputText(req)}</pre>
          {req.decisionReason && <div class="perm-desc">{req.decisionReason}</div>}
          <div class="buttons">
            <button class="secondary" onClick={() => void ctl.respond(req, { behavior: 'deny', message: tr('The user denied this.') })}>{tr('Deny')}</button>
            {!!req.suggestions?.length && (
              <button class="secondary" onClick={() => void ctl.respond(req, { behavior: 'allow', remember: true })}>{tr('Always Allow')}</button>
            )}
            <button class="primary" onClick={() => void ctl.respond(req, { behavior: 'allow' })}>{tr('Allow')}</button>
          </div>
        </div>
      ))}
    </div>
  );
}
