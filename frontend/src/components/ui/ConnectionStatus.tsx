interface ConnectionStatusProps {
  status: 'connecting' | 'open' | 'closed';
  error?: Error | null;
}

export default function ConnectionStatus({ status, error }: ConnectionStatusProps) {
  const dotClass =
    status === 'open'
      ? 'bg-success animate-glow'
      : status === 'connecting'
        ? 'bg-caution animate-pulse'
        : 'bg-ink-muted';

  return (
    <span className="inline-flex items-center gap-2">
      <span className={`w-2 h-2 rounded-full ${dotClass}`} />
      <span className="text-xs text-ink-dim capitalize font-mono">{status}</span>
      {error && <span className="text-xs text-danger ml-2 font-mono">{error.message}</span>}
    </span>
  );
}
