interface PageHeaderProps {
  eyebrow: string;
  title: string;
  right?: React.ReactNode;
}

export default function PageHeader({ eyebrow, title, right }: PageHeaderProps) {
  return (
    <div className="mb-8">
      <p className="font-mono text-xs text-ink-muted mb-1 tracking-widest uppercase">{eyebrow}</p>
      <div className="flex items-end justify-between">
        <h1 className="text-3xl font-bold text-ink tracking-tight">{title}</h1>
        {right && <div>{right}</div>}
      </div>
    </div>
  );
}
