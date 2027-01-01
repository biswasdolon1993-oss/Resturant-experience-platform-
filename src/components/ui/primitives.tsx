import type {
  ButtonHTMLAttributes,
  HTMLAttributes,
  ReactNode,
} from 'react';

type LuxuryCardProps = HTMLAttributes<HTMLDivElement> & {
  children: ReactNode;
};

export function LuxuryCard({
  children,
  className,
  ...props
}: LuxuryCardProps) {
  return (
    <div
      {...props}
      className={['ui-card', className].filter(Boolean).join(' ')}
    >
      {children}
    </div>
  );
}

type PriceDisplayProps = HTMLAttributes<HTMLSpanElement> & {
  /** Amount supplied by the server, in the currency's major unit. */
  amount: number;
  /** ISO 4217 currency code supplied by the server or outlet configuration. */
  currency: string;
  locale?: string;
};

export function PriceDisplay({
  amount,
  currency,
  locale = 'en-IN',
  className,
  ...props
}: PriceDisplayProps) {
  if (!Number.isFinite(amount)) {
    throw new RangeError('PriceDisplay requires a finite server-provided amount.');
  }

  const formatted = new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
    maximumFractionDigits: 2,
  }).format(amount);

  return (
    <span
      {...props}
      className={['ui-price', 'tabular-nums', className].filter(Boolean).join(' ')}
    >
      {formatted}
    </span>
  );
}

type TouchButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'quiet';
  children: ReactNode;
};

export function TouchButton({
  variant = 'primary',
  type = 'button',
  children,
  className,
  ...props
}: TouchButtonProps) {
  return (
    <button
      {...props}
      type={type}
      className={[
        'ui-touch-button',
        `ui-touch-button--${variant}`,
        className,
      ].filter(Boolean).join(' ')}
    >
      {children}
    </button>
  );
}

type ServiceUnitStatusProps =
  | {
      status: 'assistance' | 'pending' | 'served';
      label?: string;
    }
  | {
      status: 'idle';
      sessionState: 'active-without-order' | 'no-active-session';
      label?: string;
    };

const STATUS_LABELS = {
  assistance: 'Assistance required',
  pending: 'Order pending service',
  served: 'Served / verified',
  'active-without-order': 'Guest session active · No order',
  'no-active-session': 'No active session',
} as const;

export function ServiceUnitStatus(props: ServiceUnitStatusProps) {
  const label = props.label ?? (
    props.status === 'idle'
      ? STATUS_LABELS[props.sessionState]
      : STATUS_LABELS[props.status]
  );

  return (
    <span
      className={`ui-status ui-status--${props.status}`}
      role="status"
      aria-label={label}
    >
      {label}
    </span>
  );
}
