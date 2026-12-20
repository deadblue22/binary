// Mount points of the Settings window for other packages: import here the
// module that calls registerSettingsTab() (settings/settings.tsx) for its tab,
// so the Settings window's bundle runs it. The Agents tab (id 'agents',
// order 30, icon 'cpu') and the Shortcuts tab (id 'shortcuts', order 40,
// icon 'keyboard') show a placeholder until registered. The renderer entry
// also runs this in the main window, so a module here may install other
// per-window things (provideLocalCache, setShortcutLabeler) as well.

import './shortcuts-tab.tsx';
import '../new-session/agents-tab.tsx';

export {};
