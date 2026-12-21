import type { CSSProperties, ReactNode } from "react";
import { Inbox, Loader2 } from "lucide-react";

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger";

export interface CardProps {
  children: ReactNode;
  className?: string;
  padding?: "none" | "sm" | "md" | "lg";
  interactive?: boolean;
}

export function Card({ children, className, padding = "md", interactive = false }: CardProps) {
  return (
    <div className={cx("ui-card", `ui-card--pad-${padding}`, interactive && "is-interactive", className)}>
      {children}
    </div>
  );
}

export interface BadgeProps {
  children: ReactNode;
  tone?: BadgeTone;
  className?: string;
}

export function Badge({ children, tone = "neutral", className }: BadgeProps) {
  return <span className={cx("ui-badge", `ui-badge--${tone}`, className)}>{children}</span>;
}

export interface TagProps {
  children: ReactNode;
  tone?: BadgeTone;
  className?: string;
}

export function Tag({ children, tone = "neutral", className }: TagProps) {
  return <span className={cx("ui-tag", `ui-tag--${tone}`, className)}>{children}</span>;
}

export interface SpinnerProps {
  size?: number;
  className?: string;
  label?: string;
}

export function Spinner({ size = 16, className, label = "加载中" }: SpinnerProps) {
  return (
    <span className={cx("ui-spinner-wrap", className)} role="status" aria-label={label}>
      <Loader2 size={size} className="ui-spinner" aria-hidden />
    </span>
  );
}

export interface SkeletonProps {
  width?: number | string;
  height?: number | string;
  radius?: number | string;
  className?: string;
  style?: CSSProperties;
}

export function Skeleton({ width = "100%", height = 12, radius, className, style }: SkeletonProps) {
  return (
    <span
      className={cx("ui-skeleton", className)}
      style={{ width, height, borderRadius: radius, ...style }}
      aria-hidden
    />
  );
}

export interface EmptyStateProps {
  title: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  action?: ReactNode;
  className?: string;
}

export function EmptyState({ title, description, icon, action, className }: EmptyStateProps) {
  return (
    <div className={cx("ui-empty", className)}>
      <div className="ui-empty__icon" aria-hidden>
        {icon ?? <Inbox size={22} />}
      </div>
      <div className="ui-empty__title">{title}</div>
      {description ? <div className="ui-empty__desc">{description}</div> : null}
      {action ? <div className="ui-empty__action">{action}</div> : null}
    </div>
  );
}
