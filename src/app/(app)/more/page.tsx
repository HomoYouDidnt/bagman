import { ChevronRight, Sparkles } from "lucide-react";
import Link from "next/link";

const PAGES = [
  { href: "/plan", label: "Money plan", what: "Your goals, your money profile and the order to tackle them in." },
  { href: "/funds", label: "Funds", what: "Money put aside for something, like a car repair, with a target and progress." },
  { href: "/receipts", label: "Receipts", what: "Receipts from your email and the ones you add, matched to their charges. Export them for taxes." },
  { href: "/activity", label: "Activity", what: "Every change you or Ask Bagman made, with Undo." },
];

// What isn't in the main menu: the money plan, Funds, Receipts, Activity and connecting your AI.
export default function More() {
  return (
    <div className="max-w-2xl space-y-4">
      <section className="card overflow-hidden">
        {PAGES.map((p) => (
          <Link key={p.href} href={p.href} prefetch className="row-hover flex items-center gap-3 px-6 py-4 border-b border-line last:border-0">
            <span className="flex-1 min-w-0"><span className="block font-medium">{p.label}</span><span className="block text-sm text-muted">{p.what}</span></span>
            <ChevronRight size={18} className="text-muted shrink-0" />
          </Link>
        ))}
      </section>
      <Link href="/connect-ai" className="card-link flex items-center gap-3 px-6 py-4">
        <Sparkles size={18} className="text-muted shrink-0" />
        <span className="flex-1 font-medium">Connect your AI</span>
        <ChevronRight size={18} className="text-muted shrink-0" />
      </Link>
    </div>
  );
}
