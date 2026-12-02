/**
 * Shared text-normalisation for the HTML importer.
 *
 * Source HTML is pretty-printed: an `<a>` or `<p>` often spans several lines
 * with leading indentation, so its `textContent` carries newlines and runs of
 * spaces (`"\n      instatic"`, `"The Club\n  is how…"`). The browser collapses
 * that whitespace when rendering, so storing it verbatim would surface stray
 * leading spaces / line breaks in the editor's text fields.
 *
 * `normalizeImportedText` mirrors the browser's whitespace collapsing: runs of
 * any whitespace become a single space, and the result is trimmed.
 *
 * Lives in its own module so both `rules.ts` (element → text/label props) and
 * `walkAndMap.ts` (bare text nodes) can share it without an import cycle. The
 * text-leaf helpers below decide when an element maps to a single base.text.
 */
export function normalizeImportedText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

/** True when the element has at least one element (non-text) child. */
export function hasElementChild(el: Element): boolean {
  return el.children.length > 0
}

/**
 * True when the element's only ELEMENT children are `<br>` line breaks —
 * `<h2>Get the<br>file-based</h2>`. base.text renders authored newlines as
 * `<br>` (`textToBreakHtml`), so this shape maps back to a single base.text
 * with `\n` in its `text` prop instead of a container wrapping three nodes.
 */
function onlyLineBreakChildren(el: Element): boolean {
  if (el.children.length === 0) return false
  return Array.from(el.children).every((child) => child.tagName.toLowerCase() === 'br')
}

/**
 * Reassemble a text-with-breaks element into a `\n`-separated string:
 * text nodes verbatim, each `<br>` a newline, each line whitespace-collapsed
 * the way `normalizeImportedText` collapses plain text.
 */
function textWithLineBreaks(el: Element): string {
  let out = ''
  for (const child of Array.from(el.childNodes)) {
    // 1 = ELEMENT_NODE, 3 = TEXT_NODE (numeric so no `Node` global is needed)
    if (child.nodeType === 1 && (child as Element).tagName.toLowerCase() === 'br') {
      out += '\n'
    } else if (child.nodeType === 3) {
      out += child.textContent ?? ''
    }
  }
  return out
    .split('\n')
    .map((line) => normalizeImportedText(line))
    .join('\n')
}

/** True when the element should map to base.text (no children, or only `<br>`s). */
export function isTextLeaf(el: Element): boolean {
  return !hasElementChild(el) || onlyLineBreakChildren(el)
}

/** The base.text `text` prop for a text-leaf element. */
export function textLeafContent(el: Element): string {
  return onlyLineBreakChildren(el)
    ? textWithLineBreaks(el)
    : normalizeImportedText(el.textContent ?? '')
}
