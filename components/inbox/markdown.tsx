"use client";

import * as React from "react";
import ReactMarkdown from "react-markdown";
import type { Options as ReactMarkdownOptions } from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkEmoji from "remark-emoji";
import remarkGfm from "remark-gfm";
import { remarkPrAutolinks, unwrapDetails } from "@/lib/markdown";

const bodyText = { fontSize: "0.875rem", lineHeight: "1.6" } as const;

// Built once at module load instead of on every render, so the props
// react-markdown receives keep their identity between renders.
const BASE_REMARK_PLUGINS: NonNullable<ReactMarkdownOptions["remarkPlugins"]> = [remarkGfm, remarkEmoji];
const REHYPE_PLUGINS: NonNullable<ReactMarkdownOptions["rehypePlugins"]> = [
  rehypeRaw,
  [rehypeSanitize, defaultSchema],
];
const COMPONENTS: NonNullable<ReactMarkdownOptions["components"]> = {
  h1: ({ children }) => (
    <h1 style={{ fontSize: "1.125rem", fontWeight: 600, margin: "0.75em 0 0.25em" }}>{children}</h1>
  ),
  h2: ({ children }) => (
    <h2 style={{ fontSize: "1rem", fontWeight: 600, margin: "0.75em 0 0.25em" }}>{children}</h2>
  ),
  h3: ({ children }) => (
    <h3 style={{ fontSize: "0.875rem", fontWeight: 600, margin: "0.75em 0 0.25em" }}>{children}</h3>
  ),
  p: ({ children }) => <p style={{ margin: "0.5em 0" }}>{children}</p>,
  ul: ({ children }) => (
    <ul style={{ listStyle: "disc", paddingLeft: "1.5rem", margin: "0.5em 0" }}>{children}</ul>
  ),
  ol: ({ children }) => (
    <ol style={{ listStyle: "decimal", paddingLeft: "1.5rem", margin: "0.5em 0" }}>{children}</ol>
  ),
  li: ({ children }) => <li style={{ margin: "0.2em 0" }}>{children}</li>,
  a: ({ children, href }) => (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      style={{ textDecoration: "underline" }}
    >
      {children}
    </a>
  ),
  code: ({ children }) => (
    <code
      style={{
        fontFamily: "monospace",
        fontSize: "0.85em",
        background: "var(--muted)",
        padding: "0.1em 0.3em",
        borderRadius: "0.25rem",
        wordBreak: "break-word",
      }}
    >
      {children}
    </code>
  ),
  pre: ({ children }) => (
    <pre
      style={{
        overflowX: "auto",
        background: "var(--muted)",
        padding: "0.75rem",
        borderRadius: "0.5rem",
        fontSize: "0.8rem",
      }}
    >
      {children}
    </pre>
  ),
  blockquote: ({ children }) => (
    <blockquote
      style={{
        borderLeft: "3px solid var(--border)",
        paddingLeft: "0.75rem",
        margin: "0.5em 0",
        opacity: 0.85,
      }}
    >
      {children}
    </blockquote>
  ),
  img: ({ src, alt }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt={alt ?? ""}
      style={{ display: "inline-block", verticalAlign: "middle", maxWidth: "100%", borderRadius: "0.25rem" }}
    />
  ),
  input: (props) => <input {...props} style={{ marginRight: "0.4em" }} />,
};

/**
 * Renders a GitHub markdown body. Parsing (remark, rehype-raw, parse5,
 * sanitize) is the most expensive work in the preview drawer, so the
 * component is memoized: it re-parses only when the text or repository
 * changes, never on an unrelated parent render.
 */
export const Markdown = React.memo(function Markdown({
  text,
  repositoryUrl,
}: {
  text: string;
  repositoryUrl?: string;
}) {
  const remarkPlugins = React.useMemo<NonNullable<ReactMarkdownOptions["remarkPlugins"]>>(
    () =>
      repositoryUrl === undefined
        ? BASE_REMARK_PLUGINS
        : [...BASE_REMARK_PLUGINS, [remarkPrAutolinks, { repositoryUrl }]],
    [repositoryUrl]
  );
  const body = React.useMemo(() => unwrapDetails(text), [text]);
  return (
    <div style={bodyText}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={REHYPE_PLUGINS}
        components={COMPONENTS}
      >
        {body}
      </ReactMarkdown>
    </div>
  );
});
