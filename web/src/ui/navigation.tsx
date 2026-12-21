import {
  type InputHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useRef,
} from "react";
import { ChevronRight, Search, X } from "lucide-react";
import { Input } from "./controls";

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

/* ================= Tabs ================= */

export interface TabItem {
  key: string;
  label: ReactNode;
  icon?: ReactNode;
  badge?: ReactNode;
  disabled?: boolean;
}

export interface TabsProps {
  items: TabItem[];
  value: string;
  onChange: (key: string) => void;
  className?: string;
  ariaLabel?: string;
}

export function Tabs({ items, value, onChange, className, ariaLabel }: TabsProps) {
  const listRef = useRef<HTMLDivElement>(null);

  function focusTab(index: number) {
    const nodes = Array.from(
      listRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)') ?? [],
    );
    nodes[index]?.focus();
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const enabled = items.filter((item) => !item.disabled);
    if (!enabled.length) return;
    const current = items.findIndex((item) => item.key === value);
    const enabledIndex = enabled.findIndex((item) => item.key === items[current]?.key);
    if (event.key === "ArrowRight") {
      event.preventDefault();
      const next = enabled[(enabledIndex + 1) % enabled.length];
      onChange(next.key);
      focusTab(items.findIndex((item) => item.key === next.key));
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      const prev = enabled[(enabledIndex - 1 + enabled.length) % enabled.length];
      onChange(prev.key);
      focusTab(items.findIndex((item) => item.key === prev.key));
    } else if (event.key === "Home") {
      event.preventDefault();
      onChange(enabled[0].key);
      focusTab(items.findIndex((item) => item.key === enabled[0].key));
    } else if (event.key === "End") {
      event.preventDefault();
      const last = enabled[enabled.length - 1];
      onChange(last.key);
      focusTab(items.findIndex((item) => item.key === last.key));
    }
  }

  return (
    <div ref={listRef} className={cx("ui-tabs", className)} role="tablist" aria-label={ariaLabel} onKeyDown={onKeyDown}>
      {items.map((item) => {
        const active = item.key === value;
        return (
          <button
            key={item.key}
            type="button"
            role="tab"
            id={`ui-tab-${item.key}`}
            aria-selected={active}
            aria-controls={`ui-tabpanel-${item.key}`}
            tabIndex={active ? 0 : -1}
            disabled={item.disabled}
            className={cx("ui-tab", active && "is-active")}
            onClick={() => onChange(item.key)}
          >
            {item.icon ? <span className="ui-tab__icon">{item.icon}</span> : null}
            <span className="ui-tab__label">{item.label}</span>
            {item.badge != null ? <span className="ui-tab__badge">{item.badge}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

/* ================= Breadcrumb ================= */

export interface BreadcrumbItem {
  label: ReactNode;
  onClick?: () => void;
}

export function Breadcrumb({ items, className }: { items: BreadcrumbItem[]; className?: string }) {
  return (
    <nav className={cx("ui-breadcrumb", className)} aria-label="面包屑">
      {items.map((item, index) => {
        const last = index === items.length - 1;
        return (
          <span key={index} className="ui-breadcrumb__item">
            {last || !item.onClick ? (
              <span className="ui-breadcrumb__text" aria-current={last ? "page" : undefined}>
                {item.label}
              </span>
            ) : (
              <button type="button" className="ui-breadcrumb__link" onClick={item.onClick}>
                {item.label}
              </button>
            )}
            {!last ? <ChevronRight size={12} className="ui-breadcrumb__sep" aria-hidden /> : null}
          </span>
        );
      })}
    </nav>
  );
}

/* ================= PageHeader ================= */

export interface PageHeaderProps {
  title: ReactNode;
  description?: ReactNode;
  breadcrumb?: BreadcrumbItem[];
  actions?: ReactNode;
  /** 标题行中间插槽（主块与动作组之间的空隙，水平居中；如列表页搜索框） */
  center?: ReactNode;
  icon?: ReactNode;
  tabs?: ReactNode;
  className?: string;
}

export function PageHeader({ title, description, breadcrumb, actions, center, icon, tabs, className }: PageHeaderProps) {
  return (
    <header className={cx("ui-page-header", className)}>
      {breadcrumb?.length ? <Breadcrumb items={breadcrumb} /> : null}
      <div className="ui-page-header__row">
        <div className="ui-page-header__main">
          {icon ? <span className="ui-page-header__icon">{icon}</span> : null}
          <div className="ui-page-header__text">
            <h1 className="ui-page-header__title">{title}</h1>
            {description ? <p className="ui-page-header__desc">{description}</p> : null}
          </div>
        </div>
        {center ? <div className="ui-page-header__center">{center}</div> : null}
        {actions ? <div className="ui-page-header__actions">{actions}</div> : null}
      </div>
      {tabs ? <div className="ui-page-header__tabs">{tabs}</div> : null}
    </header>
  );
}

/* ================= SearchInput ================= */

export interface SearchInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange"> {
  value: string;
  onValueChange: (value: string) => void;
  onClear?: () => void;
}

export function SearchInput({ value, onValueChange, onClear, placeholder = "搜索", className, ...rest }: SearchInputProps) {
  return (
    <div className={cx("ui-search", className)}>
      <Search size={14} className="ui-search__icon" aria-hidden />
      <Input
        className="ui-search__input"
        value={value}
        placeholder={placeholder}
        onChange={(event) => onValueChange(event.target.value)}
        {...rest}
      />
      {value ? (
        <button
          type="button"
          className="ui-search__clear"
          aria-label="清空搜索"
          onClick={() => {
            onValueChange("");
            onClear?.();
          }}
        >
          <X size={12} />
        </button>
      ) : null}
    </div>
  );
}

/* ================= Toolbar ================= */

export interface ToolbarProps {
  left?: ReactNode;
  right?: ReactNode;
  children?: ReactNode;
  className?: string;
}

export function Toolbar({ left, right, children, className }: ToolbarProps) {
  return (
    <div className={cx("ui-toolbar", className)}>
      {left ? <div className="ui-toolbar__left">{left}</div> : null}
      {children}
      {right ? <div className="ui-toolbar__right">{right}</div> : null}
    </div>
  );
}
