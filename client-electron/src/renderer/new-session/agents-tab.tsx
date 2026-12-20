// Settings → Agents: Agent settings embedded in the Settings window.

import { tr } from '../../shared/i18n.ts';
import { registerSettingsTab } from '../settings/settings.tsx';
import { AgentSettings } from './agents.tsx';

registerSettingsTab({
  id: 'agents',
  title: () => tr('Agents'),
  icon: 'cpu',
  order: 30,
  render: () => (
    <div class="as-scroll">
      <AgentSettings />
    </div>
  ),
});
