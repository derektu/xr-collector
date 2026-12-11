import { useState } from 'react';
import { useTimeout } from '../infra/timing.js';

const COPIED_SHOWN_MS = 2000;

export function CopyButton({ label, text, onCopied, onFailed, disabled, primary = false, initialFocus = false, testId }: {
  label: string; text: () => Promise<string>; onCopied: () => void; onFailed: (error: unknown) => void;
  disabled: boolean; primary?: boolean; initialFocus?: boolean; testId: string;
}) {
  const [copies, setCopies] = useState(0);
  const [copied, setCopied] = useState(false);
  useTimeout(() => setCopied(false), copied ? COPIED_SHOWN_MS : null, copies);

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(await text());
      setCopies((count) => count + 1);
      setCopied(true);
      onCopied();
    } catch (error) {
      setCopied(false);
      onFailed(error);
    }
  }

  return <span className="copy-button">
    <button className={primary ? 'button primary' : 'button'} type="button" disabled={disabled} onClick={() => void copy()}
      data-testid={testId} {...(initialFocus ? { 'data-initial-focus': true } : {})}>{label}</button>
    <span className="copy-result" role="status">{copied ? <span className="copy-tip" data-testid={`${testId}-copied`}>已複製</span> : null}</span>
  </span>;
}
