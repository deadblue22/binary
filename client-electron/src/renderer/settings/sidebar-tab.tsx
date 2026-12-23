// Sidebar settings only patch the changed key. The main window owns folds,
// group order and the per-server layouts in the same file.
import { useEffect, useState } from 'preact/hooks';
import { tr } from '../../shared/i18n.ts';
import { sidebarPreferences, type SidebarPreferences } from '../state/sidebar-organizer.ts';
import { bridge } from '../ui/bridge.ts';
import { FormRow, FormSection, Switch } from '../ui/kit.ts';

export function SidebarSettings() {
  const [prefs, setPrefs] = useState<SidebarPreferences | null>(null);
  useEffect(() => {
    const b = bridge();
    const off = b.onFileChanged((name, value) => {
      if (name === 'sidebar.json') setPrefs(sidebarPreferences(value));
    });
    void b.readFile('sidebar.json').then(value => setPrefs(sidebarPreferences(value)));
    return off;
  }, []);
  if (!prefs) return null;
  const row = (key: keyof SidebarPreferences, label: string) => (
    <FormRow label={label}>
      <Switch help={label} checked={key === 'grouping' ? prefs.grouping === 'project' : prefs[key]}
        onChange={on => {
          const patch = { [key]: key === 'grouping' ? (on ? 'project' : 'groups') : on };
          setPrefs({ ...prefs, ...patch });
          void bridge().patchFile('sidebar.json', patch);
        }} />
    </FormRow>
  );
  return (
    <div class="ap-scroll"><div class="ap sidebar-settings">
      <div>
        <div class="k-section-title">{tr('Appearance')}</div>
        <FormSection>
          {row('showAgentIcons', tr('Show Agent Icons'))}
          {row('showStatusTags', tr('Show Status Tags'))}
        </FormSection>
      </div>
      <div>
        <div class="k-section-title">{tr('Session List')}</div>
        <FormSection>
          {row('grouping', tr('Ungrouped Sessions by Project'))}
          {row('keepUnseenInFollowUp', tr('Keep Unseen Done Sessions in Follow-up'))}
          {row('hideRunningElsewhere', tr('Hide Sessions Running in Other Apps'))}
          {row('hideExternalHistory', tr('Hide External History'))}
          {row('showMirrors', tr('Show Copies from Other Servers'))}
        </FormSection>
      </div>
    </div></div>
  );
}
