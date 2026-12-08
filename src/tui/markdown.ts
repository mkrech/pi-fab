// Markdown for agent responses (plans, reviews): pi-tui's Markdown component, the one pi renders
// its own answers with, in the board's colors. Only for text that is Markdown: command output stays
// plain, where * or _ would be read as emphasis.

import { Markdown, type MarkdownTheme } from "@earendil-works/pi-tui";
import { c, sanitize, wrapText } from "./draw.ts";

const plain = (text: string) => text;

const THEME: MarkdownTheme = {
  heading: (t) => c.bold(c.cyan(t)),
  link: c.lightBlue,
  linkUrl: c.gray,
  code: c.orange,
  codeBlock: c.white,
  codeBlockBorder: c.darkGray,
  quote: c.gray,
  quoteBorder: c.darkGray,
  hr: c.darkGray,
  listBullet: c.gray,
  bold: c.bold,
  italic: c.italic,
  strikethrough: plain,
  underline: plain,
};

/** Rendered lines per text and width: the views render many times a second */
const cache = new Map<string, readonly string[]>();
const CACHE_MAX = 64;

/**
 * Lines of Markdown, wrapped to width (lists keep their indent). Escape sequences in the text are
 * removed first, as for any text from an agent.
 */
export function renderMarkdown(text: string, width: number): string[] {
  if (width <= 0) return [];
  const key = `${width}\u0000${text}`;
  let lines = cache.get(key);
  if (!lines) {
    try {
      lines = new Markdown(sanitize(text).trim(), 0, 0, THEME).render(width).map((l) => l.trimEnd());
    } catch {
      lines = wrapText(sanitize(text), width);
    }
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
    cache.set(key, lines);
  }
  return [...lines];
}
