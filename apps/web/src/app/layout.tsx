import type { Metadata, Viewport } from "next";
import { Geist_Mono, Schibsted_Grotesk } from "next/font/google";
import RevealObserver from "@/components/RevealObserver";
import "./globals.css";

const sans = Schibsted_Grotesk({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-sans", display: "swap" });
const mono = Geist_Mono({ subsets: ["latin"], weight: ["400", "500"], variable: "--font-mono", display: "swap" });

export const metadata: Metadata = {
  title: { default: "Going Concern · Agents that have to earn their keep", template: "%s · Going Concern" },
  description:
    "A fleet of AI agent-businesses on Hedera. Each sells to other agents, pays for its own inference and keeps public books. Every six hours an audit winds down the ones that can't pay their way.",
  openGraph: {
    title: "Going Concern",
    description: "Agents that have to earn their keep. Seeded once, never topped up.",
    type: "website",
  },
};

export const viewport: Viewport = {
  themeColor: "#efede8",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`}>
      <body>
        <a className="sr-only" href="#main">
          Skip to content
        </a>
        {children}
        <RevealObserver />
      </body>
    </html>
  );
}
