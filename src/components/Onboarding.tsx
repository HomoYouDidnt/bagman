"use client";

import { Check } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Welcome } from "@/components/CountryPicker";
import { GoalPicker, type DraftPlan } from "@/components/GoalPicker";
import { DemoBankButton } from "@/components/DemoBank";
import { FeedConnect } from "@/components/FeedConnect";
import { Logo } from "@/components/Logo";
import { LinkCountNote, linkedText, useAkahu, useLinkBank, useLinkCount } from "@/components/PlaidButtons";
import { ClearTestData } from "@/components/ClearTestData";
import { ImportStatement } from "@/components/ImportStatement";
import { SimplefinConnect } from "@/components/SimplefinConnect";
import { PayFound } from "@/components/PayFound";
import { CalendarReview } from "@/components/CalendarReview";
import type { CalPending } from "@/lib/bills-calendar";
import type { PayFoundProps } from "@/lib/setup-progress";
import { WELCOME_STEPS, type WelcomeStep } from "@/lib/setup-steps";
import type { Profile } from "@/components/ProfileForm";
import { validGoalPlan, type GoalPlan } from "@/lib/advice";
import type { Fact } from "@/lib/first-fact";
import { plural } from "@/lib/format";
import { countryOf } from "@/lib/countries";
import type { AddChoices } from "@/lib/providers";
import { createClient, updateMeta } from "@/utils/supabase/client";

// The setup assistant, the one place Bagman is set up: country, how to start (real bank, practice money or by hand),
// Plaid keys when the real path needs them, the bank, a check of pay and bills, goals, then one fact from their data.
// The step is saved in profile.onboarding before it shows, so leaving halfway resumes there (the app layout sends
// them back to /welcome). Every step can be skipped. "done" (or no value, for accounts made before this) = finished.
// Reopened from Settings or Home (/welcome?step=...), it saves no step, so leaving changes nothing.
const STEPS = WELCOME_STEPS;
export type Step = WelcomeStep;

type Info = {
  status: "none" | "importing" | "thin" | "ready";
  accounts: number;
  fact?: Fact | null;
};
const load = (): Promise<Info | null> => fetch("/api/onboarding").then((r) => (r.ok ? r.json() : null)).catch(() => null);

function Head({ title, body }: { title: string; body?: string }) {
  return (
    <div>
      <h1 className="text-xl font-semibold tracking-[-0.02em]">{title}</h1>
      {body && <p className="text-sm text-muted mt-1">{body}</p>}
    </div>
  );
}
const Skip = ({ onClick, label = "Skip for now" }: { onClick: () => void; label?: string }) => (
  <button type="button" onClick={onClick} className="text-sm text-muted underline underline-offset-4 hover:text-ink">{label}</button>
);

function BankStep({ choices, country, info, next, reload, live, practice }: { choices: AddChoices; country: string; info: Info | null; next: () => void; reload: () => void; live: boolean; practice: { id: string; name: string }[] }) {
  const link = useLinkBank(undefined, { quiet: true });
  const count = useLinkCount();
  const akahu = useAkahu();
  const busy = link.busy || akahu.busy;
  // A link just finished: count what it brought in.
  const was = useRef(false);
  useEffect(() => {
    if (was.current && !busy) reload();
    was.current = busy;
  }, [busy]); // eslint-disable-line react-hooks/exhaustive-deps
  const [secs, setSecs] = useState(0);
  useEffect(() => {
    if (!busy) return;
    setSecs(0);
    const t = setInterval(() => setSecs((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [busy]);
  const linked = info?.accounts ?? 0;
  return (
    <div className="space-y-5">
      <Head title="Link your bank" body="Bagman reads your transactions through a secure link to find where your money goes. It can't move money." />
      {live && practice.length > 0 && (
        <div className="rounded-xl border border-line p-4 space-y-3">
          <p className="text-sm">Clear the practice money first, so it doesn&apos;t mix in with your real accounts.</p>
          <ClearTestData items={practice} />
        </div>
      )}
      {live && (
        <div className="rounded-xl bg-line/40 p-4 space-y-1.5 text-sm">
          <p className="font-medium">One rule for Plaid&apos;s free plan</p>
          <p className="text-muted">You get 10 bank links, and removing a bank never gives its link back. Link each bank once. If one stops working later, use Reconnect on the Accounts page.</p>
          <LinkCountNote count={count} />
        </div>
      )}
      {busy ? (
        <div className="space-y-3" role="status" aria-live="polite">
          <div className="flex justify-between text-sm"><span className="font-medium">Importing transactions...</span><span className="text-muted tabular">{secs} s</span></div>
          <div className="h-1.5 rounded-full bg-line overflow-hidden"><div className="h-full w-1/3 rounded-full bg-brand animate-[slide_1.2s_ease-in-out_infinite]" /></div>
          <p className="text-sm text-muted">This can take up to 30 seconds. Keep this page open.</p>
        </div>
      ) : (
        <>
          {(link.result || linked > 0) && (
            <p className="flex items-center gap-2 text-sm" role="status">
              <Check size={16} className="text-brand shrink-0" />
              {link.result ? linkedText(link.result) : `${plural(linked, "account")} linked`}
            </p>
          )}
          <div className="flex flex-col gap-3">
            {choices.feeds.map((f) => <FeedConnect key={f} id={f} country={country} />)}
            {choices.bank === "plaid" && <button onClick={() => link.start()} className={linked ? "btn" : "btn-primary"}>{linked ? "Link another bank" : "Link a bank or card"}</button>}
            {choices.bank === "akahu" && <button onClick={akahu.start} className={linked ? "btn" : "btn-primary"}>Link your NZ banks</button>}
            {choices.sandbox && <button onClick={() => link.start(true)} className="btn">Use a test bank</button>}
            {choices.demo && !linked && <DemoBankButton primary={!choices.bank} onDone={reload} />}
            {linked > 0 && <button onClick={next} className="btn-primary">Continue</button>}
          </div>
          {(link.error || akahu.error) && <p className="text-sm text-bad">{link.error || akahu.error}</p>}
        </>
      )}
      <div className="flex flex-wrap justify-between gap-3">
        <Link href="/accounts/add" className="text-sm text-muted underline underline-offset-4 hover:text-ink">Add accounts another way</Link>
        {!linked && !busy && <Skip onClick={next} />}
      </div>
    </div>
  );
}

// Plaid banks for this country, keys or not: the real path goes through the key step until real banks are on.
const plaidHere = (c: AddChoices) => c.bank === "plaid" || c.plaidMissing;

// The first question: how bank data comes in. SimpleFIN is the default where it reaches (US, Canada): $1.50 a month paid
// to SimpleFIN, one pasted code, no developer account. Plaid's free Trial is free for 10 bank logins for good but needs a
// developer sign-up and an ID check; it goes first when this copy already has real Plaid keys. Statement files are free
// and need no account. Practice money is a made-up bank for looking around. Any of them can change later, and accounts
// can mix ways: one that moves from one way to another counts once (handover, migration 0058).
type Way = NonNullable<Profile["bankWay"]>;
function StartStep({ choices, plaidLive, go, country }: { choices: AddChoices; plaidLive: boolean; go: (to: Step, patch?: Partial<Profile>) => void; country: { locale: string; currency: string } }) {
  const [practicing, setPracticing] = useState(false);
  const [byHand, setByHand] = useState(false);
  const plaid = plaidHere(choices);
  const other = !plaid && (!!choices.bank || choices.feeds.length > 0); // Akahu or a hosted feed: the bank step
  const pick = (way: Way, to: Step) => go(to, { bankWay: way });
  const Option = ({ title, body, onClick, primary, note }: { title: string; body: string; onClick: () => void; primary?: boolean; note?: string }) => (
    <button type="button" onClick={onClick} className={`w-full text-left rounded-xl border p-4 hover:border-ink transition-colors ${primary ? "border-ink" : "border-line"}`}>
      <span className="block font-medium">{title}{primary && <span className="ml-2 text-xs font-normal text-muted">Recommended</span>}</span>
      <span className="block text-sm text-muted mt-0.5">{body}</span>
      {note && <span className="block text-xs text-muted mt-1.5">{note}</span>}
    </button>
  );
  if (byHand)
    return (
      <div className="space-y-5">
        <Head title="Bring in statement files" body="Download statements from your bank's website (often under Download or Export on the account page: CSV, OFX, QFX, QIF or PDF) and import them here. Free, and no account anywhere. You import new ones yourself, about once a month. You can also skip this and import later." />
        <div className="flex flex-col gap-3">
          <ImportStatement accounts={[]} locale={country.locale} currency={country.currency} />
          <Link href="/accounts/add" className="btn">Add an account by hand</Link>
          <button onClick={() => pick("files", "money")} className="btn-primary">Continue</button>
        </div>
        <Skip onClick={() => setByHand(false)} label="Back" />
      </div>
    );
  const simplefinFirst = choices.simplefin && !plaidLive;
  const simplefin = choices.simplefin && (
    <Option key="sf" primary={simplefinFirst} title="SimpleFIN" body="Paste one code from SimpleFIN and your accounts come in. It updates about once a day and reaches many US and Canadian banks."
      note="$1.50 a month or $15 a year plus tax, paid to SimpleFIN. You sign up, subscribe and link your bank there, about 10 minutes." onClick={() => pick("simplefin", "simplefin")} />
  );
  const plaidOpt = plaid && (
    <Option key="plaid" primary={!simplefinFirst} title={plaidLive ? "Plaid" : "Plaid's free Trial"}
      body={plaidLive ? "Bagman reads your accounts through Plaid. It can see them, never move money." : "Free for 10 bank logins. You make a Plaid developer account and pass its ID check; Bagman walks you through it, about 30 minutes."}
      note={plaidLive ? undefined : "The 10 are for life: removing a bank never gives its login back."} onClick={() => pick("plaid", plaidLive ? "bank" : "keys")} />
  );
  return (
    <div className="space-y-5">
      <Head title="How do you want to bring in your bank data?" body="You can change this later, or mix: one way for some accounts, another for the rest. Your bank password never goes into Bagman." />
      <div className="space-y-3">
        {simplefinFirst ? [simplefin, plaidOpt] : [plaidOpt, simplefin]}
        {other && <Option primary={!plaid && !choices.simplefin} title="Link my bank" body="Bagman reads your accounts through a secure link. It can see them, never move money." onClick={() => pick("plaid", "bank")} />}
        <Option title="Statement files" body="Free, with no account anywhere. Download statements from your bank's website and import them; you bring in new ones yourself." onClick={() => setByHand(true)} />
        {practicing ? (
          <div className="rounded-xl border border-line p-4 space-y-3">
            <p className="text-sm">Bagman adds a made-up bank with a few months of made-up spending. A banner stays at the top until you switch to your real bank.</p>
            <DemoBankButton primary onDone={() => pick("practice", "money")} />
          </div>
        ) : (
          <Option title="Try it with practice money" body="Made-up accounts, so you can look around before you connect anything." onClick={() => setPracticing(true)} />
        )}
      </div>
      <Skip onClick={() => go("money")} label="Skip for now: I'll choose later in Settings" />
    </div>
  );
}

// Plaid keys for real banks, in four small steps. The secret is checked against both of Plaid's environments, so a
// Sandbox secret or a mismatched pair gets a plain reason instead of "didn't work".
function KeysStep({ next, back }: { next: () => void; back: () => void }) {
  const [part, setPart] = useState(0);
  const [id, setId] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  async function check() {
    setBusy(true);
    setMsg(null);
    const r = await fetch("/api/setup/plaid-keys", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ clientId: id, secret, want: "real" }) })
      .then((r) => r.json()).catch(() => ({ ok: false, message: "Bagman couldn't check the keys. Try again." }));
    setBusy(false);
    setMsg({ ok: !!r.ok, text: r.message ?? r.error ?? "Bagman couldn't check the keys." });
    if (r.ok) { setSecret(""); next(); }
  }
  const a = (href: string, label: string) => <a href={href} target="_blank" rel="noreferrer" className="underline underline-offset-4">{label}</a>;
  const parts = [
    { title: "Make a free Plaid account", body: <>Plaid is the service banks use to share your accounts with apps like this one. Make an account at {a("https://dashboard.plaid.com/signup", "dashboard.plaid.com")}. Plaid asks for a company name: your own name is fine. It checks your ID, so use your real details.</> },
    { title: "Turn on real banks", body: <>In Plaid&apos;s dashboard, ask for production access and pick the free Trial. It covers 10 banks. Plaid has to approve it before real banks work, so you can try practice money while you wait.</> },
  ];
  return (
    <div className="space-y-5">
      <div className="text-xs text-muted tabular">Part {part + 1} of 3</div>
      {part < 2 ? (
        <>
          <Head title={parts[part].title} />
          <p className="text-sm">{parts[part].body}</p>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Skip onClick={part ? () => setPart(part - 1) : back} label="Back" />
            <button onClick={() => setPart(part + 1)} className="btn-primary">{part === 0 ? "I have an account" : "It's turned on"}</button>
          </div>
        </>
      ) : (
        <>
          <Head title="Paste your keys" body="On Plaid's Keys page, copy the client ID and the secret marked Production. They stay on this computer." />
          <p className="text-sm">{a("https://dashboard.plaid.com/developers/keys", "Open Plaid's Keys page")}</p>
          <label className="block space-y-1"><span className="text-sm font-medium">Client ID</span><input value={id} onChange={(e) => setId(e.target.value)} autoComplete="off" spellCheck={false} className="input w-full font-mono" /></label>
          <label className="block space-y-1"><span className="text-sm font-medium">Production secret</span><input value={secret} onChange={(e) => setSecret(e.target.value)} type="password" autoComplete="off" spellCheck={false} className="input w-full font-mono" /></label>
          {msg && <p role="status" className={`text-sm ${msg.ok ? "text-brand" : "text-bad"}`}>{msg.text}</p>}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Skip onClick={() => setPart(1)} label="Back" />
            <button onClick={check} disabled={busy || !id.trim() || !secret.trim()} className="btn-primary">{busy ? "Checking with Plaid..." : "Check and save"}</button>
          </div>
        </>
      )}
    </div>
  );
}

// Pay and bills, checked once: the paycheck the bank filed as something else, and repeat payments not on the calendar yet.
function MoneyStep({ pay, bills, next }: { pay: PayFoundProps | null; bills: CalPending[]; next: () => void }) {
  const router = useRouter();
  useEffect(() => { router.refresh(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const none = !pay && !bills.length;
  return (
    <div className="space-y-5">
      <Head title="Check your pay and bills" body={none ? "Nothing to check yet. Bagman keeps looking as transactions arrive, and asks on Home when it finds your pay or a new bill." : "Bagman found these in your transactions. A quick yes or no makes Left this month right."} />
      {pay && <PayFound {...pay} />}
      {bills.length > 0 && <CalendarReview key={bills.map((b) => b.id).join()} items={bills} />}
      <div className="flex justify-end"><button onClick={next} className="btn-primary">Continue</button></div>
    </div>
  );
}

function GoalStep({ profile, save }: { profile: Profile; save: (patch: Partial<Profile>) => void }) {
  const [goals, setGoals] = useState(profile.goals ?? []);
  const [plans, setPlans] = useState<DraftPlan[]>(profile.goalPlans ?? []);
  const done = () => save({ goals, goalPlans: plans.filter((g) => goals.includes(g.goal)).map(validGoalPlan).filter((g): g is GoalPlan => !!g) });
  return (
    <div className="space-y-5">
      <Head title="What are you working toward?" body="Pick as many as you like, or type your own. Bagman puts tips for your first pick first." />
      <GoalPicker goals={goals} plans={plans} onChange={(g, p) => { setGoals(g); setPlans(p); }} showMain />
      <div className="flex items-center justify-between gap-3">
        <Skip onClick={() => save({})} />
        <button disabled={!goals.length} onClick={done} className="btn-primary">Continue</button>
      </div>
    </div>
  );
}

// Waits while a connection is still sending rows (re-syncing every few seconds, up to 90 s): never a $0 fact.
function ResultStep({ finish, back }: { finish: (href: string) => void; back: () => void }) {
  const [info, setInfo] = useState<Info | null>(null);
  const [waited, setWaited] = useState(0);
  const [going, setGoing] = useState("");
  useEffect(() => {
    let live = true;
    (async () => {
      const t0 = Date.now();
      for (;;) {
        const i = await load();
        if (!live) return;
        setInfo(i);
        setWaited(Math.round((Date.now() - t0) / 1000));
        if (!i || i.status !== "importing" || Date.now() - t0 > 90_000) return;
        await fetch("/api/plaid/sync", { method: "POST" }).catch(() => {});
        await new Promise((r) => setTimeout(r, 3000));
        if (!live) return;
      }
    })();
    return () => void (live = false);
  }, []);
  const go = (href: string) => (setGoing(href), finish(href));
  const dash = <button onClick={() => go("/")} disabled={!!going} className="btn">{going === "/" ? "Opening..." : "Go to your dashboard"}</button>;

  if (!info || (info.status === "importing" && waited <= 90))
    return (
      <div className="space-y-5" role="status" aria-live="polite">
        <Head title="Reading your transactions" body="Bagman is looking for one useful fact in your money. If your bank is still sending transactions, this can take a minute." />
        <div className="h-1.5 rounded-full bg-line overflow-hidden"><div className="h-full w-1/3 rounded-full bg-brand animate-[slide_1.2s_ease-in-out_infinite]" /></div>
      </div>
    );
  if (info.status === "none")
    return (
      <div className="space-y-5">
        <Head title="Link a bank to see your first result" body="Bagman finds one useful fact in your own transactions, like what your subscriptions cost a year." />
        <div className="flex flex-wrap gap-3"><button onClick={back} className="btn-primary">Link a bank</button>{dash}</div>
      </div>
    );
  if (info.status !== "ready" || !info.fact)
    return (
      <div className="space-y-5">
        <Head
          title={info.status === "importing" ? "Your bank is still sending transactions" : "Not enough history yet"}
          body={info.status === "importing" ? "Your dashboard fills in as they arrive." : "Bagman needs at least 2 weeks of transactions to find a pattern. Your dashboard fills in as they arrive."}
        />
        {dash}
      </div>
    );
  const f = info.fact;
  return (
    <div className="space-y-5">
      <div className="section-label">Your first result</div>
      <p className="text-2xl font-semibold tracking-[-0.02em] leading-snug">{f.headline}.</p>
      <p className="text-sm text-muted">{f.detail}</p>
      <div className="flex flex-wrap gap-3">
        <button onClick={() => go(f.cta.href)} disabled={!!going} className="btn-primary">{going === f.cta.href ? "Opening..." : f.cta.label}</button>
        {dash}
      </div>
    </div>
  );
}

export type Setup = { plaidLive: boolean; practice: { id: string; name: string }[]; pay: PayFoundProps | null; bills: CalPending[]; reopened: boolean };

export function Onboarding({ profile: initial, start, setupCountry, choices, setup }: { profile: Profile; start: Step; setupCountry?: string; choices: AddChoices; setup: Setup }) {
  const router = useRouter();
  // Setup step 3 already asked where they live: save that and start at the start step.
  const preset = start === "country" && setupCountry ? { ...initial, country: setupCountry, currency: countryOf(setupCountry).currency, onboarding: "start" } : null;
  const [profile, setProfile] = useState<Profile>(preset ?? initial);
  const [step, setStep] = useState<Step>(preset ? "start" : STEPS.includes(start) ? start : "result");
  const [info, setInfo] = useState<Info | null>(null);
  // Writes run one after another so a later step never lands before an earlier one.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const write = (p: Profile) => (queue.current = queue.current.then(() => updateMeta(createClient(), { data: { profile: p } })));

  useEffect(() => {
    if (preset) write(preset).then(() => router.refresh());
    if (!setup.reopened && location.search) history.replaceState(null, "", "/welcome");
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (step === "bank" || step === "money") load().then(setInfo);
  }, [step]);

  // Saves the answers and the step, and shows it at once. Reopened, only the answers are saved.
  function go(to: Step, patch: Partial<Profile> = {}) {
    const p = setup.reopened ? { ...profile, ...patch } : { ...profile, ...patch, onboarding: to };
    setProfile(p);
    setStep(to);
    write(p);
    // Reopened, the step lives in the address, so a reload (new keys restart Bagman's server) lands on it again.
    if (setup.reopened) history.replaceState(null, "", `/welcome?step=${to}`);
  }
  const save = (patch: Partial<Profile> = {}) => go(STEPS[STEPS.indexOf(step) + 1], patch);
  async function finish(href: string) {
    await write({ ...profile, onboarding: "done" });
    router.push(href);
  }

  // The steps their way takes: SimpleFIN's paste, or Plaid's keys and bank, not both.
  const way = profile.bankWay;
  const shown = STEPS.filter((s) => s !== "result" && (s !== "simplefin" || way === "simplefin") && (s !== "keys" || (plaidHere(choices) && (way === "plaid" || !way)))
    && (s !== "bank" || way !== "simplefin"));
  const i = shown.indexOf(step);
  const body: Record<Step, ReactNode> = {
    country: <Welcome profile={profile} onDone={(p) => { setProfile(p); setStep("start"); router.refresh(); }} />,
    start: <StartStep choices={choices} plaidLive={setup.plaidLive} go={go} country={countryOf(profile.country)} />,
    simplefin: <SimplefinConnect guide onBack={() => go("start")} onDone={() => go("money")} />,
    keys: <KeysStep next={() => { go("bank"); router.refresh(); }} back={() => go("start")} />,
    bank: <BankStep choices={choices} country={countryOf(profile.country).code} info={info} next={() => save()} reload={() => load().then(setInfo)} live={setup.plaidLive} practice={setup.practice} />,
    money: <MoneyStep pay={setup.pay} bills={setup.bills} next={() => save()} />,
    goal: <GoalStep profile={profile} save={save} />,
    result: <ResultStep finish={finish} back={() => go("bank")} />,
  };
  return (
    <div className="w-full max-w-lg space-y-5">
      <div className="flex items-center justify-between px-1">
        <Logo />
        {/* The total depends on the way they pick, so it shows only once there is one: no "of 6" turning into "of 5". */}
        {i >= 0 && <span className="text-xs text-muted tabular">Step {i + 1}{step === "country" || step === "start" ? "" : ` of ${shown.length}`}</span>}
        {setup.reopened && <Link href="/" className="text-xs text-muted underline underline-offset-4 hover:text-ink">Back to Bagman</Link>}
      </div>
      {i >= 0 && (
        <div className="h-1 bg-line rounded-full overflow-hidden mx-1"><div className="h-full bg-ink rounded-full transition-all" style={{ width: `${((i + 1) / shown.length) * 100}%` }} /></div>
      )}
      <div className="card p-6 md:p-8">{body[step]}</div>
    </div>
  );
}
