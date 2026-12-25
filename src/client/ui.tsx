import { Check, ChevronRight, Copy, X } from 'lucide-react';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { isLive } from './format';
import { useConnected } from './hooks';

export const ICON = { size: 16, strokeWidth: 1.5, 'aria-hidden': true } as const;

export function State({
  state,
  kind = 'session',
}: {
  state: string;
  kind?: 'session' | 'request';
}) {
  const connected = useConnected();
  const live = isLive(state) && connected;
  const label =
    isLive(state) && !connected
      ? 'Last seen recording'
      : isLive(state)
        ? kind === 'session'
          ? 'Recording'
          : state === 'pending'
            ? 'Waiting'
            : 'Streaming'
        : state[0].toUpperCase() + state.slice(1);
  return (
    <span className="state" data-state={live ? 'live' : isLive(state) ? 'interrupted' : state}>
      {label}
    </span>
  );
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      className="icon-button"
      aria-label={copied ? 'Copied' : label}
      title={copied ? 'Copied' : label}
      onClick={() =>
        void navigator.clipboard.writeText(text).then(
          () => setCopied(true),
          () => undefined,
        )
      }
    >
      {copied ? <Check {...ICON} /> : <Copy {...ICON} />}
    </button>
  );
}

export function Command({ children }: { children: string }) {
  return (
    <div className="command">
      <code>{children}</code>
      <CopyButton text={children} label="Copy command" />
    </div>
  );
}

export function Dialog({
  title,
  onClose,
  unsaved,
  wide,
  children,
}: {
  title: string;
  onClose: () => void;
  /** When this returns true, Escape and outside clicks ask before throwing the input away. */
  unsaved?: () => boolean;
  wide?: boolean;
  children: ReactNode;
}) {
  const [asking, setAsking] = useState(false);
  const field = useRef<Element | null>(null);
  const dismiss = () => {
    if (!unsaved?.()) return onClose();
    if (!asking) field.current = document.activeElement;
    setAsking(true);
  };
  const resume = () => {
    setAsking(false);
    if (field.current instanceof HTMLElement) field.current.focus();
  };
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useEffect(() => {
    const dialog = ref.current;
    const opener = document.activeElement;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={heading}
      data-wide={wide || undefined}
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
      onKeyDown={(event) => {
        // Browsers let a second Escape close a dialog without asking the page.
        if (event.key !== 'Escape') return;
        event.preventDefault();
        dismiss();
      }}
      onMouseDown={(event) => event.target === ref.current && dismiss()}
    >
      <div className="dialog-body">
        <header>
          <h2 id={heading}>{title}</h2>
          <button type="button" className="icon-button" aria-label="Close" onClick={dismiss}>
            <X {...ICON} />
          </button>
        </header>
        {asking && (
          <div className="problem" role="alert">
            <span>Discard your changes?</span>
            <button type="button" className="button" onClick={resume}>
              Keep editing
            </button>
            <button type="button" className="button danger" onClick={onClose}>
              Discard
            </button>
          </div>
        )}
        {children}
      </div>
    </dialog>
  );
}

export function Fold({
  title,
  meta,
  children,
}: {
  title: ReactNode;
  meta?: ReactNode;
  children: () => ReactNode;
}) {
  // Children render on first open: histories can hold megabytes.
  const [opened, setOpened] = useState(false);
  return (
    <details className="fold" onToggle={(event) => event.currentTarget.open && setOpened(true)}>
      <summary>
        <ChevronRight {...ICON} />
        <span>{title}</span>
        {meta && <span className="meta">{meta}</span>}
      </summary>
      {opened && <div className="fold-body">{children()}</div>}
    </details>
  );
}

export function Problem({ error, retry }: { error: Error; retry?: () => void }) {
  return (
    <div className="problem" role="alert">
      <span>{error.message}</span>
      {retry && (
        <button type="button" className="button" onClick={retry}>
          Try again
        </button>
      )}
    </div>
  );
}

/** Links leading `#n` evidence to the request it names. */
export function RequestLink({ sessionId, sequence }: { sessionId: string; sequence: number }) {
  return (
    <a className="request-link" href={`#/sessions/${sessionId}/requests/${sequence}`}>
      #{sequence}
    </a>
  );
}
