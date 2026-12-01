/**
 * Station-specific content definitions
 */

/** Name shown on the guide's speech bubble. */
export const GUIDE_NAME = "Nathan";

// Structure for station content
export interface StationContent {
  name: string;
  description: string;
  /**
   * What the guide "says" at this station, one bubble page per entry.
   * Long entries are split into several pages automatically.
   * EXAMPLE TEXT ONLY: replace with the real station texts.
   */
  dialogue: string[];
}

// Structure for station config
export interface StationConfig {
  guideColor?: string;
  /** Per-station GLB. Leave unset to use GUIDE_MODEL_URL from config.ts. */
  guideModelUrl?: string;
  /** Guide scale. The GLB is life-size (about 1.8 m): 0.5 = 0.9 m tall. */
  guideScale?: number;
}

// Content for each station. The key is the id encoded in the QR code
// (e.g. https://yourapp.example/ar?station=hand-portal).
export const STATION_CONTENT: Record<string, StationContent> = {
  "hand-portal": {
    name: "Hand Portal",
    description:
      "Put your hand through a picture frame: a projector clones it, and the cloned hand switches a smart lamp",
    dialogue: [
      "[DEMO] Servus! Ich bin Nathan und begleite dich heute durch die HTL Rennweg.",
      "Das hier ist das Hand-Portal. Siehst du den Bilderrahmen? Steck deine Hand einfach hindurch!",
      "Ein Projektor klont deine Hand und zeigt sie als Lichtbild auf der anderen Seite.",
      "Führ deine geklonte Hand zur smarten Lampe. Berührt sie die Lampe, geht das Licht an oder aus.",
      "Wenn du fertig bist, such den nächsten QR-Code. Ich warte dort auf dich.",
    ],
  },
  "screenreader-station": {
    name: "Screenreader Station",
    description: "Experience assistive technology for visually impaired users",
    dialogue: [
      "[DEMO] Willkommen bei der Screenreader-Station!",
      "Ein Screenreader liest Inhalte am Bildschirm laut vor, damit auch blinde Menschen das Web nutzen können.",
      "Setz die Kopfhörer auf und schließ die Augen. Findest du dich nur mit Tastatur und Sprache zurecht?",
      "Achte darauf, wie wichtig gute Bildbeschreibungen und klare Überschriften sind.",
      "Weiter geht's zur nächsten Station!",
    ],
  },
  "toft-passport": {
    name: "TOFT Passport",
    description: "Follow the paths of former students and see where an HTL education can take you",
    dialogue: [
      "[DEMO] Willkommen beim TOFT-Passport!",
      "Hier kannst du die Wege von ehemaligen Schülerinnen und Schülern der HTL Rennweg nachgehen.",
      "Wähl einen Weg aus: Studium, direkt in den Job, ein eigenes Start-up oder etwas ganz anderes.",
      "Du siehst, wo sie gelandet sind und was sie heute machen. Vielleicht ist ja dein zukünftiger Weg dabei?",
      "Danke fürs Mitmachen, und vergiss dein Erinnerungsfoto nicht!",
    ],
  },
};

// Station-specific configuration
export const STATION_CONFIG: Record<string, StationConfig> = {
  "hand-portal": { guideColor: "#4A90E2" },
  "screenreader-station": { guideColor: "#7ED321" },
  "toft-passport": { guideColor: "#D62F2F" },
};
