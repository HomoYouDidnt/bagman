// Simple mode: the menus show what most people came for, and the card-offer pages (Optimize, Bonuses, Cards) stay out
// of sight until someone switches them on. On unless the "simple" cookie says 0. The pages still open from a direct link.
export const SIMPLE_COOKIE = "simple";
export const ADVANCED = ["/optimize", "/bonuses", "/cards"];
export const isSimple = (cookie: string | undefined) => cookie !== "0";
