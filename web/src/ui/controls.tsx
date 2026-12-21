import {
  forwardRef,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from "react";
import { ChevronDown, Loader2 } from "lucide-react";

export type ControlSize = "sm" | "md";
export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ControlSize;
  loading?: boolean;
  icon?: ReactNode;
}

/** 主按钮：统一尺寸、变体、加载态与焦点样式。 */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "secondary", size = "md", loading = false, icon, className, children, disabled, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      className={cx("ui-btn", `ui-btn--${variant}`, `ui-btn--${size}`, className)}
      disabled={disabled || loading}
      {...rest}
    >
      {loading ? <Loader2 size={14} className="ui-spinner" aria-hidden /> : icon}
      {children ? <span className="ui-btn__label">{children}</span> : null}
    </button>
  );
});

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  size?: ControlSize;
  variant?: "ghost" | "secondary" | "danger";
}

/** 图标按钮：必须提供 label，用于 aria-label 与原生 title。 */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, size = "md", variant = "ghost", className, children, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      className={cx("ui-icon-btn", `ui-icon-btn--${variant}`, `ui-icon-btn--${size}`, className)}
      aria-label={label}
      title={label}
      {...rest}
    >
      {children}
    </button>
  );
});

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  invalid?: boolean;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { invalid = false, className, ...rest },
  ref,
) {
  return <input ref={ref} className={cx("ui-input", invalid && "is-invalid", className)} {...rest} />;
});

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  invalid?: boolean;
}

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  { invalid = false, className, ...rest },
  ref,
) {
  return <textarea ref={ref} className={cx("ui-textarea", invalid && "is-invalid", className)} {...rest} />;
});

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  invalid?: boolean;
}

export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { invalid = false, className, children, ...rest },
  ref,
) {
  return (
    <span className={cx("ui-select", invalid && "is-invalid", className)}>
      <select ref={ref} className="ui-select__control" {...rest}>
        {children}
      </select>
      <ChevronDown size={14} className="ui-select__caret" aria-hidden />
    </span>
  );
});

export interface CheckboxProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type"> {
  label?: ReactNode;
  description?: ReactNode;
}

export const Checkbox = forwardRef<HTMLInputElement, CheckboxProps>(function Checkbox(
  { label, description, className, ...rest },
  ref,
) {
  return (
    <label className={cx("ui-check", className)}>
      <input ref={ref} type="checkbox" className="ui-check__input" {...rest} />
      {label || description ? (
        <span className="ui-check__text">
          {label ? <span className="ui-check__label">{label}</span> : null}
          {description ? <span className="ui-check__desc">{description}</span> : null}
        </span>
      ) : null}
    </label>
  );
});

export interface RadioProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type"> {
  label?: ReactNode;
}

export const Radio = forwardRef<HTMLInputElement, RadioProps>(function Radio(
  { label, className, ...rest },
  ref,
) {
  return (
    <label className={cx("ui-radio", className)}>
      <input ref={ref} type="radio" className="ui-radio__input" {...rest} />
      {label ? <span className="ui-radio__label">{label}</span> : null}
    </label>
  );
});

export interface SwitchProps {
  checked: boolean;
  onCheckedChange?: (checked: boolean) => void;
  label?: string;
  disabled?: boolean;
  className?: string;
}

/** 开关：原生 button + role="switch"，支持键盘空格/回车。 */
export function Switch({ checked, onCheckedChange, label, disabled, className }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={cx("ui-switch", checked && "is-on", className)}
      onClick={() => onCheckedChange?.(!checked)}
    >
      <span className="ui-switch__thumb" aria-hidden />
    </button>
  );
}

export interface FieldProps {
  label?: ReactNode;
  htmlFor?: string;
  description?: ReactNode;
  error?: ReactNode;
  required?: boolean;
  children: ReactNode;
  className?: string;
}

/** 表单字段：label + 说明 + 错误信息，统一间距与可访问性关联。 */
export function Field({ label, htmlFor, description, error, required, children, className }: FieldProps) {
  return (
    <div className={cx("ui-field", error ? "is-invalid" : undefined, className)}>
      {label ? (
        <label className="ui-field__label" htmlFor={htmlFor}>
          {label}
          {required ? <span className="ui-field__required" aria-hidden>*</span> : null}
        </label>
      ) : null}
      <div className="ui-field__control">{children}</div>
      {error ? (
        <div className="ui-field__error" role="alert">{error}</div>
      ) : description ? (
        <div className="ui-field__desc">{description}</div>
      ) : null}
    </div>
  );
}
