import { Logo } from "@/components/Logo";

// There's no sign-in form: the desktop app signs its one person in by itself (auth/desktop) when it opens, and again
// whenever this page shows up. You only stay here when that didn't work, with what went wrong in ?error.
export default async function LoginPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const { error } = await searchParams;
  const devLogin = process.env.NODE_ENV !== "production" && !!process.env.DEV_LOGIN_EMAIL;
  return (
    <main className="min-h-screen grid place-items-center px-4 bg-canvas">
      <div className="card w-full max-w-sm p-8 space-y-4">
        <Logo />
        {/* Closing the window only hides Bagman in the tray, so it has to be quit to sign in again. */}
        <p className="text-sm">Bagman signs you in by itself, but it didn&apos;t this time. Quit Bagman from the tray, then open it again.</p>
        {error && <p className="text-sm text-bad" role="alert">What went wrong: {error.slice(0, 300).replace(/[.\s]*$/, ".")}</p>}
        {devLogin && (
          // POST from this page only, so another site can't sign a visitor in (auth/dev checks the origin).
          <form method="post" action="/auth/dev">
            <button className="block w-full text-center text-sm text-muted underline underline-offset-4">Skip login (dev only)</button>
          </form>
        )}
      </div>
    </main>
  );
}
