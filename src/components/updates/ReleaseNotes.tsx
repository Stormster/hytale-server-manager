import { Fragment, type ReactNode } from "react";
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

/** Drop HTML comments and everything between virustotal start/end markers. */
export function stripNoise(source: string): string {
  return source
    .replace(/<!--\s*virustotal:start\s*-->[\s\S]*?(?:<!--\s*virustotal:end\s*-->|$)/gi, "")
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "");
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
    const heading = /^#{1,6}\s+(.*?)\s*#*$/.exec(line);
    if (heading) {
      flushPara();
      flushList();
      blocks.push({ kind: "heading", text: heading[1] });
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

const INLINE_SOURCE = /\*\*(.+?)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>]+)/g;
const LINK_CLASS = "break-words text-status-update hover:underline";

function externalLink(href: string, key: string, children: ReactNode) {
  return (
    <a key={key} href={href} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>
      {children}
    </a>
  );
}

function renderInline(text: string, keyPrefix: string, allowLinks = true): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let n = 0;
  // A fresh regex per call: bold content recurses, and a shared lastIndex would be clobbered.
  const re = new RegExp(INLINE_SOURCE);
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const key = `${keyPrefix}-${n++}`;
    if (m[1] !== undefined) {
      out.push(
        <strong key={key} className="font-semibold text-foreground">
          {renderInline(m[1], key, allowLinks)}
        </strong>,
      );
    } else if (m[2] !== undefined) {
      out.push(
        <code key={key} className="rounded bg-muted px-1 py-0.5 font-mono text-[0.9em]">
          {m[2]}
        </code>,
      );
    } else if (m[3] !== undefined) {
      const href = allowLinks ? safeHttpUrl(m[4]) : null;
      // Unsafe schemes (javascript:, data:, ...) stay as inert plain text.
      out.push(href ? externalLink(href, key, m[3]) : m[0]);
    } else {
      // Bare URL: keep trailing punctuation outside the link.
      const trimmed = m[5].replace(/[.,;:!?)\]]+$/, "");
      const href = allowLinks ? safeHttpUrl(trimmed) : null;
      out.push(href ? externalLink(href, key, trimmed) : trimmed);
      re.lastIndex = m.index + trimmed.length;
      last = re.lastIndex;
      continue;
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out.map((node, i) =>
    // biome-ignore lint/suspicious/noArrayIndexKey: static, order-stable fragments
    typeof node === "string" ? <Fragment key={`${keyPrefix}-t${i}`}>{node}</Fragment> : node,
  );
}

export function ReleaseNotes({ notes, className }: { notes: string; className?: string }) {
  const blocks = parseBlocks(notes);
  if (blocks.length === 0) return null;
  return (
    <div
      className={cn(
        "max-h-56 space-y-2 overflow-y-auto rounded-md border border-border bg-background/40 p-3 text-xs leading-relaxed text-muted-foreground",
        className,
      )}
    >
      {blocks.map((block, i) => {
        const key = `b${i}`;
        if (block.kind === "heading") {
          return (
            <h4
              key={key}
              className="pt-1 text-xs font-semibold uppercase tracking-wide text-foreground first:pt-0"
            >
              {renderInline(block.text, key)}
            </h4>
          );
        }
        if (block.kind === "list") {
          return (
            <ul key={key} className="list-disc space-y-1 pl-4 marker:text-faint">
              {block.items.map((item, j) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: static list built from a string
                <li key={`${key}-${j}`}>{renderInline(item, `${key}-${j}`)}</li>
              ))}
            </ul>
          );
        }
        return <p key={key}>{renderInline(block.text, key)}</p>;
      })}
    </div>
  );
}
