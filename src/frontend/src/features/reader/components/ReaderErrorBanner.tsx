/**
 * A dismissible error banner for the reader.
 *
 * Persistent failures (rate limits, failed full-text jobs, parse errors) used to
 * stay on screen forever with no way to clear them. This banner shows the first
 * non-empty message and lets the user dismiss it; a *new* message re-appears.
 */

interface ReaderErrorBannerProps {
  /** Highest-priority non-empty message to show, if any. */
  message: string | null
  /** The message the user has already dismissed; it stays hidden. */
  dismissed?: string | null
  onDismiss: (message: string) => void
}

export function ReaderErrorBanner({ message, dismissed, onDismiss }: ReaderErrorBannerProps) {
  if (!message || message === dismissed) return null
  return (
    <div className="reader__banner reader__banner--error" role="alert">
      <span>{message}</span>
      <button
        type="button"
        className="reader__banner-dismiss"
        aria-label="关闭错误提示"
        onClick={() => onDismiss(message)}
      >
        知道了
      </button>
    </div>
  )
}
