/** Fullscreen welcome screen shown before a tour session starts. */
export interface WelcomeScreen {
  /** Root element (already attached to document.body by the factory). */
  element: HTMLElement;
  show(): void;
  hide(): void;
  /** Mounts the start button (ARButton or our own) into the welcome card. */
  mountStartButton(button: HTMLElement): void;
}

/** Completion banner plus fullscreen summary shown when the tour is done. */
export interface CompletionScreen {
  /** Host element; the caller appends it to the overlay root. */
  element: HTMLElement;
  showBanner(): void;
  showSummary(): void;
  hideSummary(): void;
  hideAll(): void;
}
