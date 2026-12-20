// "Add Server": URL and token (what `binaryd token` prints), tested with
// GET /info before it is saved. The token goes to the main process once and
// is never readable from the page again.

import { signal } from '@preact/signals';
import { useState } from 'preact/hooks';
import { tr } from '../../shared/i18n.ts';
import type { Bridge } from '../../shared/bridge.ts';

export const showAddServer = signal(false);
const bridge = () => (window as unknown as { binary: Bridge }).binary;

export function AddServerDialog() {
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [state, setState] = useState<{ busy?: boolean; error?: string; ok?: string }>({});
  if (!showAddServer.value) return null;
  const close = () => {
    showAddServer.value = false;
    setState({});
  };
  const test = async () => {
    setState({ busy: true });
    const r = await bridge().testServer({ url, token });
    setState(r.ok ? { ok: tr('Connected to {0}', r.name || url) } : { error: r.error });
  };
  const add = async () => {
    setState({ busy: true });
    const r = await bridge().addServer({ name, url, token });
    if (r.ok) {
      setName('');
      setUrl('');
      setToken('');
      close();
    } else setState({ error: r.error });
  };
  return (
    <div class="modal-backdrop" onClick={(e) => e.target === e.currentTarget && close()}>
      <form class="modal" onSubmit={(e) => (e.preventDefault(), void add())}>
        <h2>{tr('Add Server')}</h2>
        <label>
          {tr('Name')}
          <input value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} placeholder={tr('Optional')} />
        </label>
        <label>
          {tr('URL')}
          <input value={url} onInput={(e) => setUrl((e.target as HTMLInputElement).value)} placeholder="http://127.0.0.1:7350" spellcheck={false} />
        </label>
        <label>
          {tr('Token')}
          <input type="password" value={token} onInput={(e) => setToken((e.target as HTMLInputElement).value)} spellcheck={false} />
        </label>
        {state.error && <div class="form-error">{state.error}</div>}
        {state.ok && <div class="form-ok">{state.ok}</div>}
        <div class="buttons">
          <button type="button" class="secondary" onClick={close}>{tr('Cancel')}</button>
          <button type="button" class="secondary" disabled={state.busy || !url || !token} onClick={() => void test()}>{tr('Test Connection')}</button>
          <button type="submit" class="primary" disabled={state.busy || !url || !token}>{tr('Add')}</button>
        </div>
      </form>
    </div>
  );
}
