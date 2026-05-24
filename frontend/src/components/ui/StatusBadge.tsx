import type { OrderStatusValue } from '../../types';

const STATUS_CONFIG: Record<OrderStatusValue, { label: string; colour: string; dot: string }> = {
  PENDING:   { label: 'pending',   colour: 'text-caution border-caution/30 bg-caution/8',  dot: 'bg-caution' },
  CONFIRMED: { label: 'confirmed', colour: 'text-info    border-info/30    bg-info/8',      dot: 'bg-info' },
  PAID:      { label: 'paid',      colour: 'text-success border-success/30 bg-success/8',  dot: 'bg-success' },
  FAILED:    { label: 'failed',    colour: 'text-danger  border-danger/30  bg-danger/8',   dot: 'bg-danger' },
};

interface StatusBadgeProps {
  status: OrderStatusValue;
}

export default function StatusBadge({ status }: StatusBadgeProps) {
  const cfg = STATUS_CONFIG[status];
  return (
    <span className={`inline-flex items-center gap-1.5 font-mono text-xs px-2 py-0.5 rounded border ${cfg.colour}`}>
      <span className={`w-1.5 h-1.5 rounded-full ${cfg.dot}`} />
      {cfg.label}
    </span>
  );
}
