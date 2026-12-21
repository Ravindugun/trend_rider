import { useState } from 'react';
import { AlertTriangle, OctagonX, X } from 'lucide-react';

interface EmergencyStopModalProps {
  open: boolean;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function EmergencyStopModal({ open, busy, onCancel, onConfirm }: EmergencyStopModalProps) {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="emergency-title"
    >
      <div className="w-full max-w-md rounded-xl border border-red-500/40 bg-surface p-6 shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3 text-red-400">
            <OctagonX className="h-6 w-6 shrink-0" />
            <h2 id="emergency-title" className="text-lg font-semibold text-ink">
              Trigger Emergency Stop?
            </h2>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Close emergency stop dialog"
            className="rounded-md p-1 text-ink-muted hover:bg-surface-elevated hover:text-ink"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mt-3 text-sm leading-relaxed text-ink-muted">
          This immediately disables the bot, cancels all active linear orders on Bybit, and closes every open position with a reduce-only market order.
        </p>

        <div className="mt-6 flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="rounded-lg border border-hairline-strong px-4 py-2 text-sm font-medium text-ink hover:bg-surface-elevated disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className="rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-500 disabled:opacity-50"
          >
            {busy ? 'Stopping...' : 'Confirm Emergency Stop'}
          </button>
        </div>
      </div>
    </div>
  );
}

interface MainnetConfirmModalProps {
  open: boolean;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: (confirmationText: string) => void;
}

const REQUIRED_PHRASE = 'I UNDERSTAND THE RISK';

export function MainnetConfirmModal({
  open,
  busy,
  error,
  onCancel,
  onConfirm,
}: MainnetConfirmModalProps) {
  const [text, setText] = useState('');

  if (!open) return null;
  const matches = text === REQUIRED_PHRASE;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="mainnet-title"
    >
      <div className="w-full max-w-md rounded-xl border border-red-500/40 bg-surface p-6 shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3 text-red-400">
            <AlertTriangle className="h-6 w-6 shrink-0" />
            <h2 id="mainnet-title" className="text-lg font-semibold text-ink">
              Switch to Bybit Mainnet
            </h2>
          </div>
          <button
            type="button"
            onClick={() => {
              setText('');
              onCancel();
            }}
            aria-label="Close mainnet switch dialog"
            className="rounded-md p-1 text-ink-muted hover:bg-surface-elevated hover:text-ink"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mt-3 text-sm leading-relaxed text-ink-muted">
          Mainnet trades real funds on <span className="font-mono text-ink">api.bybit.com</span>. Your bot will be stopped automatically when switching, and your live max position size cap will apply.
        </p>

        <div className="mt-4">
          <label htmlFor="mainnet-confirm-input" className="block text-xs font-medium text-ink-muted">
            Type <span className="font-mono text-red-400">{REQUIRED_PHRASE}</span> to confirm
          </label>
          <input
            id="mainnet-confirm-input"
            type="text"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={REQUIRED_PHRASE}
            autoComplete="off"
            className="mt-2 w-full rounded-lg border border-hairline-strong bg-canvas px-3 py-2 font-mono text-sm text-ink placeholder:text-ink-dim focus:border-red-500 focus:outline-none"
          />
          {error && <p className="mt-2 text-xs text-red-400">{error}</p>}
        </div>

        <div className="mt-6 flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={() => {
              setText('');
              onCancel();
            }}
            disabled={busy}
            className="rounded-lg border border-hairline-strong px-4 py-2 text-sm font-medium text-ink hover:bg-surface-elevated disabled:opacity-50"
          >
            Stay on Demo
          </button>
          <button
            type="button"
            disabled={!matches || busy}
            onClick={() => {
              onConfirm(text);
              setText('');
            }}
            className="rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {busy ? 'Switching...' : 'Enable Mainnet'}
          </button>
        </div>
      </div>
    </div>
  );
}
