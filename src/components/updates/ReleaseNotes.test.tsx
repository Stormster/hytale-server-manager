import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_INLINE_SPANS, parseBlocks, ReleaseNotes, renderInline } from "./ReleaseNotes";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(notes: string) {
  act(() => root.render(<ReleaseNotes notes={notes} />));
  return container;
}

describe("ReleaseNotes", () => {
  it("renders headings, lists, bold and code", () => {
    const c = render(
      "Intro line\nwrapped.\n\n### New\n- **Save window.** Server `settings` page\n  continues here.\n* Second item\n",
    );
    expect(c.querySelector("h4")?.textContent).toBe("New");
    expect(c.querySelectorAll("p")).toHaveLength(1);
    expect(c.querySelector("p")?.textContent).toBe("Intro line wrapped.");
    const items = c.querySelectorAll("li");
    expect(items).toHaveLength(2);
    expect(items[0].querySelector("strong")?.textContent).toBe("Save window.");
    expect(items[0].querySelector("code")?.textContent).toBe("settings");
    expect(items[0].textContent).toContain("continues here.");
    expect(c.textContent).not.toContain("###");
    expect(c.textContent).not.toContain("**");
  });

  it("renders GitHub-generated notes with bare urls and a markdown link", () => {
    const c = render(
      "## What's Changed\n* Title by @Stormster in https://github.com/o/r/pull/29\n\n**Full Changelog**: https://github.com/o/r/compare/v4.0.0...v4.0.1\n\nSee [the docs](https://example.com/docs).",
    );
    const links = [...c.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "https://github.com/o/r/pull/29",
      "https://github.com/o/r/compare/v4.0.0...v4.0.1",
      "https://example.com/docs",
    ]);
    for (const a of links) {
      expect(a.getAttribute("target")).toBe("_blank");
      expect(a.getAttribute("rel")).toBe("noopener noreferrer");
    }
    expect(c.querySelector("strong")?.textContent).toBe("Full Changelog");
  });

  it("does not link trailing punctuation", () => {
    const c = render("Visit https://example.com/x.");
    expect(c.querySelector("a")?.getAttribute("href")).toBe("https://example.com/x");
    expect(c.textContent).toBe("Visit https://example.com/x.");
  });

  it("rejects non-http links and leaves them as text", () => {
    const c = render("[click](javascript:alert(1)) and [d](data:text/html,x) and [f](ftp://x.y/z)");
    expect(c.querySelector("a")).toBeNull();
    expect(c.textContent).toContain("[click](javascript:alert(1)");
  });

  it("never interprets raw HTML", () => {
    const c = render(
      '<details><summary>More</summary>\n<img src=x onerror="alert(1)"><script>alert(1)</script>\n</details>',
    );
    expect(c.querySelector("details, img, script, summary")).toBeNull();
    expect(c.textContent).toContain("<details>");
    expect(c.textContent).toContain("<script>alert(1)</script>");
  });

  it("drops comments and the virustotal block", () => {
    const c = render(
      "Hello\n\n<!-- virustotal:start -->\n### VirusTotal\n- scan https://virustotal.com/x\n<!-- virustotal:end -->\n\nBye <!-- hidden --> there",
    );
    expect(c.textContent).toContain("Hello");
    expect(c.textContent).toContain("Bye  there");
    expect(c.textContent).not.toContain("VirusTotal");
    expect(c.textContent).not.toContain("virustotal");
    expect(c.textContent).not.toContain("<!--");
  });

  it("drops an unterminated virustotal block and renders nothing for empty notes", () => {
    expect(render("Keep\n<!-- virustotal:start -->\nsecret").textContent).toBe("Keep");
    expect(render("<!-- only a comment -->\n").innerHTML).toBe("");
  });

  it("shows an unterminated comment opener as text instead of dropping the notes", () => {
    const c = render("Before\n\n<!-- never closed\n\n- still here");
    expect(c.textContent).toContain("Before");
    expect(c.textContent).toContain("<!-- never closed");
    expect(c.textContent).toContain("still here");
  });

  it("cuts very long notes and points to the release page", () => {
    const c = render(`${"word ".repeat(10_000)}\n\nTAIL-MARKER`);
    expect(c.textContent).not.toContain("TAIL-MARKER");
    expect(c.textContent).toContain("full notes are on the release page");
  });

  it("renders a small adversarial input without hanging", () => {
    const c = render("[a](".repeat(500));
    expect(c.textContent).toContain("[a](");
  });
});

/**
 * Pure parsing cost (block parser plus the inline pass, no React or DOM) on uncapped 160 KB
 * inputs. The quadratic patterns this guards against took seconds to minutes; the generous
 * limit keeps slow CI runners from flaking.
 */
function parseAll(input: string) {
  const budget = { left: MAX_INLINE_SPANS };
  for (const block of parseBlocks(input)) {
    if (block.kind === "list") block.items.forEach((t, i) => renderInline(t, `l${i}`, budget));
    else renderInline(block.text, "b", budget);
  }
}

describe("ReleaseNotes parsing cost", () => {
  it.each([
    ["unclosed links", "[a](".repeat(40_000)],
    ["heading with inner spaces", `# a${" ".repeat(160_000)}b`],
    ["heading with inner hashes", `# a${"#".repeat(160_000)}b`],
    ["url with trailing dots", `https://x.y/${".".repeat(1_900)}a `.repeat(80)],
    ["unclosed bold", "**a ".repeat(40_000)],
    ["unclosed backticks", "`a ".repeat(50_000)],
    ["unclosed comments", "<!-- a ".repeat(25_000)],
    ["unclosed virustotal comments", "<!--  virustotal:start ".repeat(8_000)],
    ["long bare url", `https://x.y/${"a".repeat(160_000)}`],
  ])("parses adversarial %s in well under a second", (_name, input) => {
    const start = performance.now();
    parseAll(input);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
