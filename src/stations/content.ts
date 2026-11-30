import type { ServerOrigin } from '@/types';

/**
 * Station-specific content definitions
 */

// Define the structure for station content
interface StationContent {
  name: string;
  description: string;
  content: string;
  guideMessage: string;
}

// Define the structure for station config
interface StationConfig {
  guideColor?: string;
  guideModelUrl?: string;
}

// Define content for each station
export const STATION_CONTENT: Record<string, StationContent> = {
  "hand-portal": {
    name: "Hand Portal",
    description: "Control a smart lamp using hand gestures from a distance",
    content: `
      <div class="station-content">
        <h2>Hand Portal</h2>
        <p>Use your hand movements to control the smart lamp without touching it.</p>
        <div class="interactive-demo">
          <p><strong>How it works:</strong></p>
          <ul>
            <li>Move your hand over the lamp area</li>
            <li>Gesture up to turn on</li>
            <li>Gesture down to turn off</li>
            <li>Swipe left/right to adjust brightness</li>
          </ul>
        </div>
      </div>
    `,
    guideMessage: "Welcome to the Hand Portal! Try controlling the lamp with gestures."
  },
  "screenreader-station": {
    name: "Screenreader Station",
    description: "Experience assistive technology for visually impaired users",
    content: `
      <div class="station-content">
        <h2>Screenreader Station</h2>
        <p>Explore how screen readers work with different digital content.</p>
        <div class="interactive-demo">
          <p><strong>Features:</strong></p>
          <ul>
            <li>Narration of web content</li>
            <li>Audio descriptions of images</li>
            <li>Keyboard navigation simulation</li>
            <li>Text-to-speech conversion</li>
          </ul>
        </div>
      </div>
    `,
    guideMessage: "Welcome to the Screenreader Station! Explore how assistive technology works."
  },
  "toft-passport": {
    name: "TOFT Passport",
    description: "Digital identity verification system",
    content: `
      <div class="station-content">
        <h2>TOFT Passport</h2>
        <p>Digital identity verification for secure access to services.</p>
        <div class="interactive-demo">
          <p><strong>How it works:</strong></p>
          <ul>
            <li>Digital document verification</li>
            <li>Biometric authentication</li>
            <li>Secure data sharing</li>
            <li>Privacy-preserving identity proof</li>
          </ul>
        </div>
      </div>
    `,
    guideMessage: "Welcome to TOFT Passport! Learn about secure digital identity verification."
  }
};

// Station-specific configuration
export const STATION_CONFIG: Record<string, StationConfig> = {
  "hand-portal": {
    guideColor: "#4A90E2",
    guideModelUrl: "/models/hand-portal-guide.glb"
  },
  "screenreader-station": {
    guideColor: "#7ED321",
    guideModelUrl: "/models/screenreader-guide.glb"
  },
  "toft-passport": {
    guideColor: "#D62F2F",
    guideModelUrl: "/models/toft-guide.glb"
  }
};