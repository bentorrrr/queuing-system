interface AlertBannerProps {
  variant: 'danger' | 'info';
  children: React.ReactNode;
}

export default function AlertBanner({ variant, children }: AlertBannerProps) {
  const classes =
    variant === 'danger'
      ? 'border border-danger/30 bg-danger/8 rounded px-4 py-3 text-sm font-mono text-danger'
      : 'border border-info/30 bg-info/8 rounded px-4 py-3 text-sm font-mono text-info';

  return <div className={classes}>{children}</div>;
}
