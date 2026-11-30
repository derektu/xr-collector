import { showModalOnMount } from '../infra/dialog.js';
import type { LeaveButtons } from './save-actions.js';

export function ConfirmLeave({ choices, saving, canSave, onCancel, onDiscard, onSave }: {
  choices: LeaveButtons;
  saving: boolean;
  canSave: boolean;
  onCancel: () => void;
  onDiscard: () => void;
  onSave: () => void;
}) {
  return <dialog ref={showModalOnMount} className="confirm-dialog" aria-labelledby="confirm-leave-title" data-testid="confirm-leave"
    onCancel={(event) => { event.preventDefault(); if (!saving) onCancel(); }}>
    <h2 id="confirm-leave-title">修改還沒儲存</h2>
    <div className="dialog-actions">
      <button type="button" className="button" disabled={saving} onClick={onCancel} data-testid="leave-cancel">取消</button>
      <button type="button" className="button danger-outline" disabled={saving} onClick={onDiscard} data-testid="leave-discard">{choices.discard}</button>
      <button type="button" className="button primary" disabled={saving || !canSave} onClick={onSave} data-initial-focus
        data-testid="leave-save" data-status={choices.save.status}>{saving ? choices.save.runningLabel : choices.save.label}</button>
    </div>
  </dialog>;
}
