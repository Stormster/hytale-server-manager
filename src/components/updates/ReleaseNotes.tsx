import { Fragment, memo, type ReactNode, useMemo } from "react";
import { cn } from "@/lib/utils";

/**
 * Small, dependency-free renderer for release notes (GitHub-flavoured markdown subset).
 *
 * It builds React elements only (no innerHTML), so raw HTML in the notes is shown as plain
 * text and never interpreted. Supported: headings, `-`/`*` lists with wrapped lines,
 * paragraphs, **bold**, `code`, [text](http(s) url) and bare http(s) URLs. HTML comments
 * and the virustotal start/end block the release workflow appends are dropped.
 */

type Block =
  | { kind: "heading"; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "paragraph"; text: string };

/** Notes longer than this are cut: keeps parsing fast whatever a release contains. */
export const MAX_NOTES_CHARS = 20_000;

/** Drop HTML comments (only terminated ones) and everything between virustotal markers. */
export function stripNoise(source: string): string {
  const noVirusTotal = source.replace(
    /<!--\s*virustotal:start\s*-->[\s\S]*?(?:<!--\s*virustotal:end\s*-->|$)/gi,
    "",
  );
  let out = "";
  let pos = 0;
  for (;;) {
    const open = noVirusTotal.indexOf("<!--", pos);
    const close = open < 0 ? -1 : noVirusTotal.indexOf("-->", open + 4);
    // No terminated comment left (an unterminated "<!--" is shown as text).
    if (close < 0) return out + noVirusTotal.slice(pos);
    out += noVirusTotal.slice(pos, open);
    pos = close + 3;
  }
}

/** Strip trailing "#" and whitespace with a single backward scan (no backtracking regex). */
function trimTrailingHashes(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === "#" || /\s/.test(text[end - 1]))) end--;
  return text.slice(0, end);
}

/** Strip trailing sentence punctuation from a bare URL with a backward scan. */
function trimTrailingPunctuation(url: string): string {
  let end = url.length;
  while (end > 0 && ".,;:!?)]".includes(url[end - 1])) end--;
  return url.slice(0, end);
}

export function parseBlocks(source: string): Block[] {
  const blocks: Block[] = [];
  let para: string[] = [];
  let list: string[] | null = null;
  const flushPara = () => {
    if (para.length) blocks.push({ kind: "paragraph", text: para.join(" ") });
    para = [];
  };
  const flushList = () => {
    if (list) blocks.push({ kind: "list", items: list });
    list = null;
  };
  for (const raw of stripNoise(source).replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!line) {
      flushPara();
      flushList();
      continue;
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      flushPara();
      flushList();
      // Closing hashes ("## Title ##") are dropped without a backtracking pattern.
      blocks.push({ kind: "heading", text: trimTrailingHashes(heading[1]) });
      continue;
    }
    const item = /^[-*+]\s+(.*)$/.exec(line);
    if (item) {
      flushPara();
      list ??= [];
      list.push(item[1]);
      continue;
    }
    if (list) {
      // Wrapped continuation of the previous list item.
      list[list.length - 1] += ` ${line}`;
    } else {
      para.push(line);
    }
  }
  flushPara();
  flushList();
  return blocks;
}

function safeHttpUrl(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}

const INLINE_SOURCE =
  /\*\*(.{1,300}?)\*\*|`([^`]{1,300})`|\[([^\]]{1,300})\]\(([^)\s]{1,1000})\)|(https?:\/\/[^\s<>]{1,1000})/g;
const LINK_CLASS = "break-words text-status-update hover:underline";

function externalLink(href: string, key: string, children: ReactNode) {
  return (
    <a key={key} href={href} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>
      {children}
    </a>
  );
}

/** Formatted spans allowed in one notes box; the rest of the text stays plain. */
export const MAX_INLINE_SPANS = 400;

export function renderInline(
  text: string,
  keyPrefix: string,
  budget: { left: number },
): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let n = 0;
  // A fresh regex per call: bold content recurses, and a shared lastIndex would be clobbered.
  const re = new RegExp(INLINE_SOURCE);
  for (let m = re.exec(text); m && budget.left > 0; m = re.exec(text)) {
    budget.left--;
    if (m.index > last) out.push(text.slice(last, m.index));
    const key = `${keyPrefix}-${n++}`;
    if (m[1] !== undefined) {
      out.push(
        <strong key={key} className="font-semibold text-foreground">
          {renderInline(m[1], key, budget)}
        </strong>,
      );
    } else if (m[2] !== undefined) {
      out.push(
        <code key={key} className="rounded bg-muted px-1 py-0.5 font-mono text-[0.9em]">
          {m[2]}
        </code>,
      );
    } else if (m[3] !== undefined) {
      const href = safeHttpUrl(m[4]);
      // Unsafe schemes (javascript:, data:, ...) stay as inert plain text.
      out.push(href ? externalLink(href, key, m[3]) : m[0]);
    } else {
      // Bare URL: keep trailing punctuation outside the link.
      const trimmed = trimTrailingPunctuation(m[5]);
      const href = safeHttpUrl(trimmed);
      out.push(href ? externalLink(href, key, trimmed) : trimmed);
      re.lastIndex = m.index + trimmed.length;
      last = re.lastIndex;
      continue;
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out.map((node, i) =>
    typeof node === "string" ? <Fragment key={`${keyPrefix}-t${i}`}>{node}</Fragment> : node,
  );
}

export const ReleaseNotes = memo(function ReleaseNotes({
  notes,
  className,
}: {
  notes: string;
  className?: string;
}) {
  const truncated = notes.length > MAX_NOTES_CHARS;
  // Built once per notes string: download-progress ticks re-render the parent, not this.
  const content = useMemo(() => {
    const blocks = parseBlocks(notes.slice(0, MAX_NOTES_CHARS));
    const budget = { left: MAX_INLINE_SPANS };
    return blocks.map((block, i) => {
      const key = `b${i}`;
      if (block.kind === "heading") {
        return (
          <h4
            key={key}
            className="pt-1 text-xs font-semibold uppercase tracking-wide text-foreground first:pt-0"
          >
            {renderInline(block.text, key, budget)}
          </h4>
        );
      }
      if (block.kind === "list") {
        return (
          <ul key={key} className="list-disc space-y-1 pl-4 marker:text-faint">
            {block.items.map((item, j) => (
              <li key={`${key}-${j}`}>{renderInline(item, `${key}-${j}`, budget)}</li>
            ))}
          </ul>
        );
      }
      return <p key={key}>{renderInline(block.text, key, budget)}</p>;
    });
  }, [notes]);
  if (content.length === 0) return null;
  return (
    <div
      className={cn(
        "max-h-56 space-y-2 overflow-y-auto rounded-md border border-border bg-background/40 p-3 text-xs leading-relaxed text-muted-foreground",
        className,
      )}
    >
      {content}
      {truncated && <p className="text-faint">… The full notes are on the release page.</p>}
    </div>
  );
});
