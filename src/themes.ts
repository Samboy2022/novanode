/**
 * xterm.js themes from the design system (03 §2.2). Shaped like xterm's `ITheme` so hosts can pass
 * them straight to `new Terminal({ theme })` without NovaNode importing the peer dependency.
 * The high-contrast theme and CSS tokens arrive with P12.T7.
 */
export interface TerminalTheme {
  background: string;
  foreground: string;
  cursor: string;
  selectionBackground: string;
  black: string; red: string; green: string; yellow: string;
  blue: string; magenta: string; cyan: string; white: string;
  brightBlack: string; brightRed: string; brightGreen: string; brightYellow: string;
  brightBlue: string; brightMagenta: string; brightCyan: string; brightWhite: string;
}

/** Default dark theme (03 §2.1–§2.2). */
export const darkTheme: TerminalTheme = {
  background: '#0B1020', foreground: '#E6EAF5', cursor: '#4F7CFF', selectionBackground: '#243056',
  black: '#1B2238', brightBlack: '#4B587C',
  red: '#EF4444', brightRed: '#F87171',
  green: '#22C55E', brightGreen: '#4ADE80',
  yellow: '#F59E0B', brightYellow: '#FBBF24',
  blue: '#4F7CFF', brightBlue: '#7C9CFF',
  magenta: '#C084FC', brightMagenta: '#D8B4FE',
  cyan: '#38BDF8', brightCyan: '#7DD3FC',
  white: '#E6EAF5', brightWhite: '#FFFFFF',
};

/** Light theme (03 §2.1–§2.2). */
export const lightTheme: TerminalTheme = {
  background: '#FFFFFF', foreground: '#111827', cursor: '#2F5BEA', selectionBackground: '#D9DEEA',
  black: '#2E3440', brightBlack: '#6B7280',
  red: '#B91C1C', brightRed: '#DC2626',
  green: '#15803D', brightGreen: '#16A34A',
  yellow: '#B45309', brightYellow: '#D97706',
  blue: '#2F5BEA', brightBlue: '#3B82F6',
  magenta: '#7E22CE', brightMagenta: '#9333EA',
  cyan: '#0369A1', brightCyan: '#0284C7',
  white: '#374151', brightWhite: '#111827',
};
