import * as React from 'react';
import { Card } from '@/components/ui/card';
import { cn } from '@/lib/utils';

/**
 * A headed block of the Settings → Integrations tab ("Drive connection",
 * "Email sync"). The heading is deliberately loud so the page reads as sections
 * rather than one long run of cards; the provider cards sit under it.
 *
 * Presentation only: it owns no state and calls nothing.
 *
 * @param {{ id?: string, icon?: React.ReactNode, title: React.ReactNode, description?: React.ReactNode, badge?: React.ReactNode, action?: React.ReactNode, className?: string, children?: React.ReactNode }} props
 */
export function IntegrationSection({ id, icon, title, description, badge, action, className, children }) {
  const headingId = id ? `${id}-heading` : undefined;
  return (
    <section id={id} aria-labelledby={headingId} className={cn('flex flex-col gap-4 animate-fade-in', className)}>
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3">
        <div className="flex min-w-0 flex-col gap-1">
          <h2 id={headingId} className="flex flex-wrap items-center gap-2 text-xl font-extrabold tracking-tight text-foreground">
            {icon && <span className="text-primary">{icon}</span>}
            <span>{title}</span>
            {badge}
          </h2>
          {description && <p className="text-xs text-muted-foreground">{description}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

/** Two columns once the content area is wide enough, one on a phone. */
export function ProviderGrid({ className, children }) {
  return <div className={cn('grid grid-cols-1 gap-4 lg:grid-cols-2', className)}>{children}</div>;
}

/**
 * One provider (Google Drive, OneDrive, Gmail, Outlook): icon + name + status on
 * top, the linked account right under it, then whatever the caller puts in the
 * body, and the actions in the footer.
 *
 * @param {{ icon?: React.ReactNode, name: React.ReactNode, status?: React.ReactNode, account?: React.ReactNode, accountHint?: React.ReactNode, dimmed?: boolean, footer?: React.ReactNode, className?: string, children?: React.ReactNode }} props
 */
export function ProviderCard({ icon, name, status, account, accountHint, dimmed = false, footer, className, children, ...rest }) {
  return (
    <Card
      className={cn(
        'flex flex-col gap-4 p-5',
        dimmed && 'border-border/60 bg-muted/30 opacity-70 transition-opacity hover:opacity-100 focus-within:opacity-100',
        className,
      )}
      {...rest}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-2.5 text-base font-bold text-foreground">
          {icon && (
            <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
              {icon}
            </span>
          )}
          <span>{name}</span>
        </span>
        {status}
      </div>

      {account && (
        <div className="flex flex-col gap-0.5">
          <span className="text-2xs font-bold uppercase tracking-[0.04em] text-muted-foreground">Connected account</span>
          <span className="break-all text-sm font-semibold text-foreground">{account}</span>
          {accountHint && <span className="text-xs text-muted-foreground">{accountHint}</span>}
        </div>
      )}

      {children}

      {footer && <div className="mt-auto flex flex-wrap items-center gap-2 pt-1">{footer}</div>}
    </Card>
  );
}

/**
 * Collapsed "Details" disclosure for the rarely used controls of a card. Native
 * <details>: keyboard and screen-reader friendly with no state to keep in sync.
 * `open` only sets the starting state, so a card that needs attention opens on
 * load without trapping it open afterwards.
 */
export function CardDetails({ summary = 'Details', defaultOpen = false, children }) {
  return (
    <details className="group rounded-lg border border-border/70 bg-background/30" open={defaultOpen || undefined}>
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-xs font-bold text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
        <span>{summary}</span>
        <span aria-hidden className="transition-transform group-open:rotate-180">▾</span>
      </summary>
      <div className="flex flex-col gap-3 px-3 pb-3 text-xs">{children}</div>
    </details>
  );
}
