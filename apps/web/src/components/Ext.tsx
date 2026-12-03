import type { ReactNode } from "react";

/**
 * A link to a block explorer. On sample data the ids are made up, so the text is
 * shown without a link rather than pointing at something that does not exist.
 */
export default function Ext({ href, live, children, className }: { href: string | null; live: boolean; children: ReactNode; className?: string }) {
  if (!href) return <span className={className}>{children}</span>;
  if (!live)
    return (
      <span className={className} title="Sample id: not on chain">
        {children}
      </span>
    );
  return (
    <a className={className} href={href} target="_blank" rel="noreferrer">
      {children}
      <span aria-hidden="true"> ↗</span>
    </a>
  );
}
