// The find bar's look, from the UI kit (TranscriptView.searchBar): the
// magnifying glass, a plain field, the options menu, a spinner, the counter,
// "Loaded messages only", previous / next / close. State and logic: find.ts.

import { render } from 'preact';
import { tr } from '../../shared/i18n.ts';
import { Icon, IconButton, MenuButton, Spinner, TextField } from '../ui/kit.ts';
import type { FindBar } from './find.ts';

function View({ bar }: { bar: FindBar }) {
  const n = bar.matches.length;
  const i = bar.selected ? bar.matches.indexOf(bar.selected) + 1 : 0;
  return (
    <>
      <Icon name="magnifyingglass" />
      <TextField plain class="find-field" value={bar.query} placeholder={tr('Find in conversation')} onValue={(v) => bar.setQuery(v)}
        onEnter={(e) => {
          e.preventDefault();
          bar.step(e.shiftKey ? -1 : 1);
        }}
        onEscape={(e) => {
          e.preventDefault();
          bar.close();
        }} />
      <MenuButton iconOnly icon="line.3.horizontal.decrease.circle" help={tr('Search Options')} class="find-opts"
        items={() => [
          { id: 'tools', label: tr('Include Tools'), checked: bar.options.tools },
          { id: 'thinking', label: tr('Include Thinking'), checked: bar.options.thinking },
        ]}
        onPick={(id) => bar.setOptions(id === 'tools' ? { tools: !bar.options.tools } : { thinking: !bar.options.thinking })} />
      {bar.finding && <Spinner mini />}
      <span class="count" title={tr('Matching messages')}>{bar.query ? `${i} / ${n}` : ''}</span>
      {bar.source?.hasMore && !bar.finding && bar.query ? <span class="note">{tr('Loaded messages only')}</span> : null}
      <IconButton icon="chevron.up" size={22} help={tr('Previous Match')} disabled={!n} onClick={() => bar.step(-1)} />
      <IconButton icon="chevron.down" size={22} help={tr('Next Match')} disabled={!n} onClick={() => bar.step(1)} />
      <IconButton icon="xmark" size={22} help={tr('Close Search')} onClick={() => bar.close()} />
    </>
  );
}

export function renderFindBar(bar: FindBar, el: HTMLElement): void {
  render(<View bar={bar} />, el);
}
