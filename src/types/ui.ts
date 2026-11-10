/** Pre-session welcome card with the start control. */
export interface WelcomeScreen {
  /** Root element, appended to document.body by the factory */
  element: HTMLElement;
  /** Put the platform's start button (ARButton or our own) into the card */
  mountStartButton(button: HTMLElement): void;
  show(): void;
  hide(): void;
}

/** Tour-complete banner and summary overlay. */
export interface CompletionScreen {
  /** Root element, appended to the overlay */
  element: HTMLElement;
  /** Small non-blocking banner with a "Finish tour" button */
  showBanner(): void;
  /** Full summary listing the visited stations in order */
  showSummary(visitedNames: string[]): void;
  hideSummary(): void;
  /** Hide banner and summary (used on reset) */
  hideAll(): void;
}
