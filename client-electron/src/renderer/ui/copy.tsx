import { useState } from 'preact/hooks';
import { tr } from '../../shared/i18n.ts';
import { copyNotice, performCopy } from './clipboard.ts';
import { Button, IconButton } from './controls.tsx';
import { Icon } from './icon.tsx';

export function CopyButton({ write, iconHelp, disabled }: {
  write: () => Promise<void>;
  iconHelp?: string;
  disabled?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const click = () => void performCopy(write, setCopied);
  const label = copied ? tr('Copied') : iconHelp ?? tr('Copy');
  if (iconHelp) {
    return <IconButton icon={copied ? 'checkmark' : 'doc.on.doc'} size={20} help={label}
      tint={copied ? 'var(--success)' : undefined} disabled={disabled} onClick={click} />;
  }
  return (
    <Button disabled={disabled} onClick={click} aria-label={label} help={label}>
      <span class="copy-label">
        <span style={{ visibility: copied ? 'hidden' : 'visible' }}>{tr('Copy')}</span>
        {copied && <Icon name="checkmark" />}
      </span>
    </Button>
  );
}

export function CopyNotice() {
  const result = copyNotice.value;
  if (!result) return null;
  const ok = result === 'copied';
  return (
    <div class="copy-notice" role={ok ? 'status' : 'alert'}>
      <Icon name={ok ? 'checkmark' : 'exclamationmark.triangle'} />
      {ok ? tr('Copied') : tr('Copy failed')}
    </div>
  );
}
