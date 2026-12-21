import {
  Component, lazy, useState,
  type ComponentType, type ErrorInfo, type LazyExoticComponent, type ReactNode,
} from "react";

/** 出错时的兜底 UI 工厂：拿到 error 与 retry（重新渲染子树 / 重新 import 该 chunk） */
export type ErrorFallback = (error: Error, retry: () => void) => ReactNode;

interface ErrorBoundaryProps {
  children: ReactNode;
  /** 渲染期未捕获错误时展示；retry 会重置错误并重试 */
  fallback: ErrorFallback;
  /** 捕获错误时的副作用（日志 / 上报） */
  onCatch?: (error: Error, errorInfo: ErrorInfo) => void;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * 渲染期错误兜底：接住子树抛出的未捕获错误（含 React.lazy 的 chunk 加载失败），
 * 避免整棵应用因一处异常而白屏。默认只重置 error；chunk 场景配合 useRetryableLazy 重 import。
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    this.props.onCatch?.(error, errorInfo);
  }

  private handleRetry = () => this.setState({ error: null });

  render() {
    const { error } = this.state;
    if (error) return this.props.fallback(error, this.handleRetry);
    return this.props.children;
  }
}

/**
 * 可重试的 React.lazy：普通 lazy 的 import() 一旦 reject 就被永久缓存，重新挂载救不回来；
 * 这里在 retry 时重建 lazy、重新 import()，用于"重新加载某块"。返回 [懒组件, 重新触发加载]。
 * 用 any 承载 props，避免动态 import 模块类型联合导致泛型推断失败。
 * 命名以 use 开头：内部调用 useState，必须在组件/Hook 内使用。
 */
export function useRetryableLazy(
  loader: () => Promise<{ default: ComponentType<any> }>,
): [LazyExoticComponent<ComponentType<any>>, () => void] {
  const [comp, setComp] = useState<LazyExoticComponent<ComponentType<any>>>(() => lazy(loader));
  const retry = () => setComp(lazy(loader));
  return [comp, retry];
}
