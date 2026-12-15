/**
 * Hand-drawn inline SVG icon set. Icons are created with `createElementNS`,
 * share a 24px grid, rounded caps and a 1.7 stroke. No icon fonts, sprite
 * sheets, remote assets or runtime dependencies are used.
 */

const SVG_NS = "http://www.w3.org/2000/svg";

export const ICON_PATHS = {
  brand: ["M12 3.2 20.2 12 12 20.8 3.8 12 12 3.2Z"],
  overview: [
    "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z",
    "m15.8 8.2-2.1 5.4-5.4 2.1 2.1-5.4 5.4-2.1Z",
  ],
  brief: [
    "M6 3.5h8.4L19 8.1v12.4H6z",
    "M14.4 3.5v4.6H19",
    "M9 12h6.6",
    "M9 15.6h4.6",
  ],
  items: [
    "M4 5.5h4.6v4.6H4z",
    "M4 13.9h4.6v4.6H4z",
    "M11.6 7.8H20",
    "M11.6 16.2H20",
  ],
  milestone: ["M6 21V4", "M6 4h11.4l-2.2 4.2 2.2 4.3H6"],
  releases: [
    "M12 3 20.5 7.5v9L12 21 3.5 16.5v-9L12 3Z",
    "M3.8 7.6 12 12l8.2-4.4",
    "M12 12v9",
    "M7.8 5.3 16.2 9.7",
  ],
  activity: ["M3 12h3.8l2.3-5.6L13.4 17l2.3-5H21"],
  refresh: ["M20 11a8 8 0 1 0-2.4 5.7", "M20 4v7h-7"],
  plus: ["M12 5v14", "M5 12h14"],
  close: ["m6 6 12 12", "M18 6 6 18"],
  chevron: ["m6 9 6 6 6-6"],
  check: ["m4.6 12.4 4.9 5L19.6 6.6"],
  arrowRight: ["M4 12h16", "m13 5 7 7-7 7"],
  arrowUpRight: ["M7 17 17 7", "M8 7h9v9"],
  link: [
    "M10.2 13.8a4.5 4.5 0 0 0 6.4 0l2-2a4.5 4.5 0 0 0-6.4-6.4l-1.1 1.1",
    "M13.8 10.2a4.5 4.5 0 0 0-6.4 0l-2 2a4.5 4.5 0 0 0 6.4 6.4l1.1-1.1",
  ],
  alert: ["M12 3.5 2.8 20.1h18.4L12 3.5Z", "M12 9.2v4.9", "M12 17.4h.01"],
  info: [
    "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z",
    "M12 11v5.2",
    "M12 7.8h.01",
  ],
  clock: [
    "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z",
    "M12 7v5.2l3.2 1.9",
  ],
  block: [
    "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z",
    "m5.7 5.7 12.6 12.6",
  ],
  play: ["m8.6 5 10.4 7-10.4 7V5Z"],
  cancel: [
    "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z",
    "m9 9 6 6",
    "m15 9-6 6",
  ],
  logout: ["M9 4.5H5v15h4", "M15.5 8 20 12l-4.5 4", "M20 12H9.5"],
  user: [
    "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z",
    "M4.5 20.5a7.5 7.5 0 0 1 15 0",
  ],
  calendar: [
    "M5 5h14v15.5H5z",
    "M5 9.6h14",
    "M8.5 3v4",
    "M15.5 3v4",
  ],
  lock: ["M6 10h12v10.5H6z", "M9 10V7a3 3 0 0 1 6 0v3"],
  shield: [
    "M12 3 5 6v5.2c0 4.3 2.9 7.5 7 9 4.1-1.5 7-4.7 7-9V6l-7-3Z",
    "m8.8 11.8 2.2 2.2 4.2-4.4",
  ],
  branch: [
    "M6.5 19V5",
    "M6.5 8.5h7a4 4 0 0 1 4 4V19",
    "M3.5 19h6",
    "M14.5 19h6",
  ],
  command: [
    "M9 3.5h6v2.7a2.8 2.8 0 0 0 2.8 2.8h2.7v6h-2.7a2.8 2.8 0 0 0-2.8 2.8v2.7H9v-2.7a2.8 2.8 0 0 0-2.8-2.8H3.5V9h2.7A2.8 2.8 0 0 0 9 6.2V3.5Z",
  ],
  decision: [
    "M4 5.5h16v11H12l-4 3v-3H4z",
    "m8.4 10.6 2.2 2.2 4.8-5",
  ],
  copy: ["M9 9h10.5v10.5H9z", "M5.5 15H4.5V4.5H15v1"],
  search: ["M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Z", "m16.2 16.2 4.2 4.2"],
  filter: ["M4 6h16", "M7 12h10", "M10 18h4"],
  sparkle: [
    "M12 3.5v4.2",
    "M12 16.3v4.2",
    "M3.5 12h4.2",
    "M16.3 12h4.2",
    "m6.2 6.2 2.9 2.9",
    "m14.9 14.9 2.9 2.9",
    "m17.8 6.2-2.9 2.9",
    "m9.1 14.9-2.9 2.9",
  ],
  inbox: [
    "M4 5.5h16v13H4z",
    "M4 13.5h4l1.6 2.4h4.8l1.6-2.4h4",
  ],
  dot: ["M12 12h.01"],
} as const;

export type IconName = keyof typeof ICON_PATHS;

export interface IconOptions {
  readonly size?: number | undefined;
  readonly className?: string | undefined;
  readonly strokeWidth?: number | undefined;
}

export function icon(name: IconName, options: IconOptions = {}): SVGSVGElement {
  const size = options.size ?? 18;
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("xmlns", SVG_NS);
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", String(options.strokeWidth ?? 1.7));
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  if (options.className !== undefined && options.className.length > 0) {
    svg.setAttribute("class", options.className);
  }
  for (const path of ICON_PATHS[name]) {
    const shape = document.createElementNS(SVG_NS, "path");
    shape.setAttribute("d", path);
    svg.appendChild(shape);
  }
  return svg;
}