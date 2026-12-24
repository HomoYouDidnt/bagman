import { ChevronRight, Sparkles } from "lucide-react";
import { cookies } from "next/headers";
import Link from "next/link";
import { SimpleSwitch } from "@/components/SimpleSwitch";
import { isSimple, SIMPLE_COOKIE } from "@/lib/simple-mode";

const PAGES = [
  { href: "/plan", label: "Money plan", what: "Your goals and the order to tackle them in." },
  { href: "/funds", label: "Funds", what: "Money put aside for something, like a car repair, with a target and progress." },
  { href: "/receipts", label: "Receipts", what: "Receipts from your email and the ones you add, matched to their charges. Export them for taxes." },
  { href: "/activity", label: "Activity", what: "Every change you or Ask Bagman made, with Undo." },
];
const EXTRA = [
  { href: "/optimize", label: "Optimize", what: "Where idle cash could earn more, and fees you could drop." },
  { href: "/bonuses", label: "Bonuses", what: "Bank and card sign-up offers that fit how you spend." },
  { href: "/cards", label: "Cards", what: "Which of your cards to use where." },
];

// What isn't in the main menu: the money plan, Funds, Receipts, connecting your AI and, outside Simple mode, the card-offer pages.
export default async function More() {
  const simple = isSimple((await cookies()).get(SIMPLE_COOKIE)?.value);
  return (
    <div className="max-w-2xl space-y-4">
      <section className="card overflow-hidden">
        {[...PAGES, ...(simple ? [] : EXTRA)].map((p) => (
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
      <section className="card px-6 py-4"><SimpleSwitch simple={simple} /></section>
    </div>
  );
}
