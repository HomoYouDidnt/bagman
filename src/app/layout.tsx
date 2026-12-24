import type { Metadata } from "next";
import localFont from "next/font/local";
import "./globals.css";

// Figtree (SIL Open Font License, src/fonts/OFL.txt), kept in the app so a build or a page load fetches nothing.
// It's a variable font (weights 300 to 900) in two parts, split the way Google Fonts serves it: Latin, loaded up front,
// and Latin Extended, fetched from the app itself only when a page has those letters.
const figtree = localFont({
  src: [{ path: "../fonts/figtree-latin.woff2", weight: "300 900", style: "normal" }],
  variable: "--font-figtree",
  declarations: [
    { prop: "font-family", value: "Figtree" },
    { prop: "unicode-range", value: "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD" },
  ],
});
const figtreeExt = localFont({
  src: [{ path: "../fonts/figtree-latin-ext.woff2", weight: "300 900", style: "normal" }],
  variable: "--font-figtree-ext", // unused; it only keeps this half's @font-face on the page
  preload: false,
  adjustFontFallback: false,
  declarations: [
    { prop: "font-family", value: "Figtree" },
    { prop: "unicode-range", value: "U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C4, U+2113, U+2C60-2C7F, U+A720-A7FF" },
  ],
});

export const metadata: Metadata = {
  title: "Bagman",
  description: "Where your money went.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* Apply the saved theme before paint; no attribute means follow the system. */}
        <script dangerouslySetInnerHTML={{ __html: `try{var t=localStorage.getItem("theme");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch(e){}` }} />
      </head>
      <body className={`${figtree.variable} ${figtreeExt.variable} antialiased`}>{children}</body>
    </html>
  );
}
