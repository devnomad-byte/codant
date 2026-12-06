import { Component, type ReactNode } from "react";

/** Original Root rendering failure boundary, kept separate from input and host resource ownership. */
export class TuiErrorBoundary extends Component<
  { readonly children?: ReactNode; readonly onFatal: (error: unknown) => void },
  Record<string, never>
> {
  static getDerivedStateFromError(): Record<string, never> {
    return {};
  }
  override componentDidCatch(error: unknown): void {
    this.props.onFatal(error);
  }
  override render(): ReactNode {
    return this.props.children;
  }
}
